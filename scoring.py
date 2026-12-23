"""Find each piece of the sentence in one recording, then score every piece separately."""
import array
import io
import unicodedata
import wave
from concurrent.futures import ThreadPoolExecutor

RATE = 16000
HOP = 0.01      # seconds between loudness readings
REACH = 0.09    # how far a cut may move from where Azure put it, in seconds
EDGE = 0.03     # seconds of quiet kept next to a word when there is a pause
SILENCE = 0.3   # seconds of quiet added around a piece, which speech tools expect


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


def locate(audio, start, sentence, pieces, recognise):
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
            groups[after:] = locate(audio, end, (" " if " " in sentence else "").join(rest), rest, recognise)
        except NothingHeard:
            pass
    return groups


def quiet_level(levels):
    """Anything below this counts as a pause: a little above the room noise, well below the voice."""
    ordered = sorted(levels)
    noise, voice = ordered[len(ordered) // 20], ordered[len(ordered) * 9 // 10]
    return max(noise * 1.5, noise + (voice - noise) * 0.06)


def refine(levels, words):
    """Move each cut to the quietest moment near it. Neighbouring words never share sound."""
    words = sorted((w for w in words if w["end"] is not None), key=lambda w: w["start"])
    if not words or not levels:
        return
    quiet, total = quiet_level(levels), len(levels) * HOP
    is_quiet = lambda i: 0 <= i < len(levels) and levels[i] <= quiet
    # A cut may take at most a quarter of a word from each side, so short words survive.
    lows = [w["end"] - (w["end"] - w["start"]) / 4 for w in words]
    highs = [w["start"] + (w["end"] - w["start"]) / 4 for w in words[1:]]
    for a, b, low, high in zip(words, words[1:], lows, highs):
        low, high = min(low, high), max(low, high)
        first = int(max(low, min(a["end"], b["start"]) - REACH) / HOP)
        last = min(len(levels) - 1, max(first, int(min(high, max(a["end"], b["start"]) + REACH) / HOP)))
        if first > last:
            continue
        best = min(range(first, last + 1), key=levels.__getitem__)
        left = right = best
        while is_quiet(left - 1) and left * HOP > low:
            left -= 1
        while is_quiet(right + 1) and right * HOP < high:
            right += 1
        if (right - left) * HOP > 2 * EDGE:  # A real pause: end one word early in it, start the next one late in it.
            a["end"], b["start"] = left * HOP + EDGE, right * HOP - EDGE
        else:
            a["end"] = b["start"] = (best + 0.5) * HOP
    # The outer edges: keep going until it is quiet, so the first and last sounds are whole.
    i = int(words[0]["start"] / HOP)
    stop = i - int(REACH / HOP)
    while i > max(0, stop) and not is_quiet(i):
        i -= 1
    words[0]["start"] = max(0, i * HOP - EDGE)
    i = min(len(levels) - 1, int(words[-1]["end"] / HOP))
    stop = i + int(REACH / HOP)
    while i < min(len(levels) - 1, stop) and not is_quiet(i):
        i += 1
    words[-1]["end"] = min(total, i * HOP + EDGE)


def score_piece(audio, piece, words, recognise, is_error, only=False):
    """Score one piece from its own clip. Falls back to the first listen if the clip is too short to judge.

    `only` means the recording holds just this piece, so there is nothing to cut out and score again."""
    heard = [w for w in words if w["end"] is not None]
    result = {"text": piece, "words": words, "start": None, "end": None,
              "score": round(sum(w["score"] for w in words) / len(words)) if words else 0}
    if not heard:
        return result, False
    start, end = min(w["start"] for w in heard), max(w["end"] for w in heard)
    result.update(start=start, end=end)
    if only:
        return result, False
    try:
        overall, again = parse(recognise(audio.cut(start, end).padded(), piece), start - SILENCE)
    except NothingHeard:
        return result, False
    except is_error:
        return result, True
    missed = lambda ws: sum(w["kind"] == "missed" for w in ws)
    if overall is None or not again or missed(again) > missed(words):
        return result, False  # Cutting the clip lost a word that was heard the first time.
    if [(w["word"], w["kind"]) for w in again] == [(w["word"], w["kind"]) for w in words]:
        for new, old in zip(again, words):  # Times from the full sentence are steadier than from a short clip.
            new.update(start=old["start"], end=old["end"])
            # Either listen can wrongly mark a good word down. A real mistake scores low both times.
            new["score"] = max(new["score"], old["score"])
        overall = max(overall, sum(w["score"] for w in again) / len(again))
    else:
        for w in again:
            w["clip"] = True
    result.update(score=round(overall), words=again)
    return result, False


def blocks(pieces, results):
    """One block per word of the translation. Azure may split words differently, so match by position."""
    out, index = [], 0
    for words, result in zip(pieces, results):
        heard_in, end = group(result["words"], words), 0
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


def assess(audio, sentence, word_lists, recognise, is_error):
    """word_lists holds the words of each piece. Returns the overall score and one block per word."""
    gap = " " if " " in sentence else ""
    pieces = [gap.join(words) for words in word_lists]
    levels = audio.loudness()
    groups = locate(audio, 0, sentence, pieces, recognise)
    refine(levels, [w for g in groups for w in g])
    job = lambda i: score_piece(audio, pieces[i], groups[i], recognise, is_error, len(pieces) == 1)
    with ThreadPoolExecutor(4) as pool:
        done = list(pool.map(job, range(len(pieces))))
    # Azure's free tier may allow one request at a time, so retry failures one by one.
    results = [job(i)[0] if failed else result for i, (result, failed) in enumerate(done)]
    if any([w.pop("clip", False) for r in results for w in r["words"]]):
        refine(levels, [w for r in results for w in r["words"]])
    for r in results:
        heard = [w for w in r["words"] if w["end"] is not None]
        if heard:
            r["start"], r["end"] = min(w["start"] for w in heard), max(w["end"] for w in heard)
    for item in [x for r in results for x in (r, *r["words"])]:
        if item["start"] is not None:
            item["start"] = round(max(0, item["start"]), 3)
            item["end"] = round(min(audio.seconds, item["end"]), 3)
    size = [max(1, sum(w["kind"] != "extra" for w in r["words"])) for r in results]
    return {"score": round(sum(r["score"] * n for r, n in zip(results, size)) / sum(size)), "words": blocks(word_lists, results)}
