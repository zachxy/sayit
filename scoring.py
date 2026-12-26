"""Find and score each word of a sentence in one recording, with as few Azure requests as possible."""
import array
import io
import unicodedata
import wave

RATE = 16000
HOP = 0.01      # seconds between loudness readings
PAUSE = 0.06    # a longer gap than this between two words is a pause, in seconds
BEFORE = 0.05   # extra sound kept before a word: Azure's times are more often late than early
AFTER = 0.01    # extra sound kept after a word
TINY = 0.12     # a word shorter than this is hard to hear alone, so it joins a neighbour
SILENCE = 0.3   # seconds of quiet added around a clip, which speech tools expect
GAP = 0.2       # seconds of quiet between clips that are sent together
DOUBT = 60      # words that score lower than this are heard a second time


class NothingHeard(Exception):
    pass


class Audio:
    """16 kHz mono 16-bit sound that can be cut by time."""

    def __init__(self, pcm):
        self.pcm, self.seconds = pcm, len(pcm) / 2 / RATE

    @classmethod
    def from_wav(cls, data):
        with wave.open(io.BytesIO(data)) as w:
            if (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (RATE, 1, 2):
                raise ValueError("expected 16 kHz mono 16-bit WAV")
            return cls(w.readframes(w.getnframes()))

    def cut(self, start, end):
        return Audio(self.pcm[int(start * RATE) * 2:int(end * RATE) * 2])

    def loudness(self):
        """Average level every 10 ms, smoothed over 30 ms."""
        samples, step = array.array("h", self.pcm), int(RATE * HOP)
        raw = [sum(map(abs, samples[i:i + step])) / step for i in range(0, len(samples) - step + 1, step)]
        return [sum(raw[max(0, i - 1):i + 2]) / len(raw[max(0, i - 1):i + 2]) for i in range(len(raw))]

    def padded(self):
        quiet = bytes(int(SILENCE * RATE) * 2)
        return Audio(quiet + self.pcm + quiet)

    def wav(self):
        out = io.BytesIO()
        with wave.open(out, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
            w.writeframes(self.pcm)
        return out.getvalue()


def parse(result, offset=0.0):
    """Read Azure's answer. Returns (overall score, words), with times moved by `offset` seconds."""
    if result.get("RecognitionStatus") != "Success" or not result.get("NBest"):
        raise NothingHeard
    best = result["NBest"][0]

    def get(item, key):
        return item.get(key, item.get("PronunciationAssessment", {}).get(key))

    words = []
    for w in best.get("Words", []):
        kind = {"Omission": "missed", "Insertion": "extra"}.get(get(w, "ErrorType"), "said")
        word = {"word": w["Word"], "score": round(get(w, "AccuracyScore") or 0), "kind": kind, "start": None, "end": None}
        if kind != "missed":
            start = w.get("Offset", 0) / 1e7 + offset
            word.update(start=start, end=start + w.get("Duration", 0) / 1e7)
        words.append(word)
    return get(best, "PronScore"), words


def letters(text):
    return "".join(c for c in text.casefold() if unicodedata.category(c)[0] in "LMN")


def group(words, pieces):
    """Put each word in the piece it belongs to, by finding it in the sentence from left to right."""
    whole, ends = "", []
    for piece in pieces:
        whole += letters(piece)
        ends.append(len(whole))
    groups, cursor = [[] for _ in pieces], 0
    for w in words:
        middle = cursor
        if w["kind"] != "extra":
            plain = letters(w["word"])
            # Only look a little way ahead, so one odd word cannot push the rest out of place.
            found = whole.find(plain, cursor, cursor + len(plain) + 12) if plain else -1
            if found >= 0:
                w["at"] = found
                middle, cursor = found + len(plain) / 2, found + len(plain)
        groups[next((i for i, end in enumerate(ends) if middle < end), len(pieces) - 1)].append(w)
    return groups


def locate(audio, start, sentence, pieces, recognise, extra):
    """Find the words of every piece. Azure can stop listening at a pause, so carry on after it."""
    _, words = parse(recognise(audio.cut(start, audio.seconds), sentence), start)
    groups = group(words, pieces)
    heard = [i for i, g in enumerate(groups) if any(w["kind"] == "said" for w in g)]
    if not heard:
        raise NothingHeard
    after = heard[-1] + 1
    end = max(w["end"] for g in groups for w in g if w["end"])
    if after < len(pieces) and audio.seconds - end > 0.5:
        rest = pieces[after:]
        try:
            groups[after:] = locate(audio, end, (" " if " " in sentence else "").join(rest), rest, extra, extra)
        except NothingHeard:
            pass
    return groups


def quiet_level(levels):
    """Anything below this counts as a pause: a little above the room noise, well below the voice."""
    ordered = sorted(levels)
    noise, voice = ordered[len(ordered) // 20], ordered[len(ordered) * 9 // 10]
    return max(noise * 1.5, noise + (voice - noise) * 0.06)


def second_listen(audio, pieces, groups, recognise):
    """Azure sometimes marks a well-spoken word very low. Hear all doubtful pieces again, in one request.

    A real mistake scores low both times, so each word keeps its better score."""
    said = lambda words: [w for w in words if w["end"] is not None]
    doubtful = [i for i, words in enumerate(groups) if any(w["kind"] == "said" and w["score"] < DOUBT for w in words)]
    if not doubtful:
        return
    quiet = bytes(int(GAP * RATE) * 2)
    clips = [audio.cut(max(0, min(w["start"] for w in said(groups[i])) - BEFORE), max(w["end"] for w in said(groups[i])) + AFTER).pcm
             for i in doubtful]
    texts = [pieces[i] for i in doubtful]
    try:
        _, words = parse(recognise(Audio(quiet.join(clips)).padded(), " ".join(texts)))
    except NothingHeard:
        return
    for i, again in zip(doubtful, group(words, texts)):
        if [(w["word"], w["kind"]) for w in again] == [(w["word"], w["kind"]) for w in groups[i]]:
            for old, new in zip(groups[i], again):
                old["score"] = max(old["score"], new["score"])


def blocks(pieces, groups):
    """One block per word of the translation. Azure may split words differently, so match by position."""
    out, index = [], 0
    for words, heard_words in zip(pieces, groups):
        heard_in, end = group(heard_words, words), 0
        for i, heard in enumerate(heard_in):
            end += len(letters(words[i]))
            spoken = [w for w in heard if w["kind"] != "extra"]
            if spoken:
                timed = [w for w in spoken if w["start"] is not None]
                out.append({"first": index, "last": index, "kind": "said" if timed else "missed",
                            "score": round(sum(w["score"] for w in spoken) / len(spoken)),
                            "start": min((w["start"] for w in timed), default=None),
                            "end": max((w["end"] for w in timed), default=None)})
            else:  # Azure heard this word as part of a neighbour, so they share a block.
                later = next((w for g in heard_in[i + 1:] for w in g if w["kind"] != "extra"), None)
                forward = later is not None and later.get("at", end) < end
                out.append({"first": index, "last": index, "kind": "join", "forward": forward})
            out += [{"kind": "extra", "word": w["word"], "score": 0, "start": w["start"], "end": w["end"]}
                    for w in heard if w["kind"] == "extra"]
            index += 1
    done, waiting = [], None
    for b in out:
        if b["kind"] == "join":
            before = next((d for d in reversed(done) if d["kind"] != "extra"), None)
            if before and not b["forward"] and waiting is None:
                before["last"] = b["last"]
            elif waiting is None:
                waiting = b["first"]
        else:
            if waiting is not None and b["kind"] != "extra":
                b["first"], waiting = waiting, None
            done.append(b)
    return done


def join_tiny(found, pieces, spaced):
    """Very short words cannot be judged by ear on their own, so they share a block: "un petit"."""
    piece_of = [i for i, words in enumerate(pieces) for _ in words]
    length = lambda b: b["end"] - b["start"]
    found, i = list(found), 0

    def together(a, b):
        return (0 <= a and b < len(found) and found[a]["kind"] == found[b]["kind"] == "said"
                and piece_of[found[a]["first"]] == piece_of[found[b]["first"]]
                and found[b]["start"] - found[a]["end"] <= PAUSE)

    while i < len(found):
        if found[i]["kind"] == "said" and length(found[i]) < TINY:
            # Small words usually belong to the next word. In Japanese and Thai they follow the word they belong to.
            spots = [(i, i + 1), (i - 1, i)] if spaced else [(i - 1, i), (i, i + 1)]
            spot = next((s for s in spots if together(*s)), None)
            if spot:
                a, b = found[spot[0]], found[spot[1]]
                sizes = [x["last"] - x["first"] + 1 for x in (a, b)]
                score = round((a["score"] * sizes[0] + b["score"] * sizes[1]) / sum(sizes))
                found[spot[0]:spot[1] + 1] = [{**a, "last": b["last"], "end": b["end"], "score": score}]
                i = spot[0]
                continue
        i += 1
    return found


def with_margins(found, seconds):
    """Azure's own word times are the best cuts. Moving them to a quiet moment made them worse: words are quiet inside too."""
    for b in found:
        if b["start"] is not None:
            b.update(start=round(max(0, b["start"] - BEFORE), 3), end=round(min(seconds, b["end"] + AFTER), 3))
    return found


def find_words(audio, sentence, word_lists, recognise):
    """Where each word is in a sentence that was said correctly."""
    gap = " " if " " in sentence else ""
    groups = locate(audio, 0, sentence, [gap.join(words) for words in word_lists], recognise, recognise)
    found = with_margins(blocks(word_lists, groups), audio.seconds)
    return [{k: b[k] for k in ("first", "last", "start", "end")} for b in found if b["kind"] == "said"]


def assess(audio, sentence, word_lists, recognise, errors):
    """word_lists holds the words of each piece. Returns the overall score and one block per word.

    Uses one request, or two when a word scores low. `errors` are the ones that must not spoil a second request."""
    def extra(clip, text):
        try:
            return recognise(clip, text)
        except errors:
            raise NothingHeard  # The first answer is good enough to show.

    gap = " " if " " in sentence else ""
    pieces = [gap.join(words) for words in word_lists]
    groups = locate(audio, 0, sentence, pieces, recognise, extra)
    second_listen(audio, pieces, groups, extra)
    needed = [w["score"] for g in groups for w in g if w["kind"] != "extra"]
    found = join_tiny(blocks(word_lists, groups), word_lists, bool(gap))
    return {"score": round(sum(needed) / max(1, len(needed))), "words": with_margins(found, audio.seconds)}
