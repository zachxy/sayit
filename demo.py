"""Sample answers for `python app.py --demo`, so the page can be tried without any keys."""
import math
import re

import scoring



def chunk(*words):
    """A piece made of (text, phonetic, meaning) words."""
    words = [dict(zip(("text", "phonetic", "meaning"), w)) for w in words]
    gap = "" if re.search("[\u0e00-\u0e7f]", words[0]["text"]) else " "
    return {"text": gap.join(w["text"] for w in words), "phonetic": " ".join(w["phonetic"] for w in words),
            "meaning": " ".join(w["meaning"] for w in words), "words": words}


FR_OPEN = chunk(("Est-ce que", "ess kuh", "(question)"), ("je", "zhuh", "I"), ("pourrais", "poo-REH", "could"))
FR_PLEASE = chunk(("s'il vous plaît ?", "seel voo PLEH", "please"))


def build(chunks, meaning, note, joiner=" "):
    return {"status": "translation", "questions": [], "chunks": chunks, "meaning": meaning, "note": note,
            "translation": joiner.join(c["text"] for c in chunks), "phonetic": " ".join(c["phonetic"] for c in chunks)}


def translate(text, target, answers):
    if re.sub(r"\W+", " ", text.lower()).strip() != "can i order this in a large":
        return None
    picked = " ".join(str(a.get("answer", "")) for a in answers).lower()
    if target == "fr-FR":
        if not answers:
            return {"status": "questions", "questions": [{"id": "meaning", "question": "What do you want in a large?", "options": [
                {"label": "A drink or food", "detail": "A bigger portion"}, {"label": "Clothes", "detail": "Size L"}]}]}
        if "clothes" in picked:
            middle = [chunk(("commander", "koh-mahn-DAY", "order"), ("ça", "sah", "this")),
                      chunk(("en", "ahn", "in"), ("taille", "tye", "size"), ("L,", "EL", "L"))]
            meaning = "Could I order this in size L, please?"
        else:
            middle = [chunk(("avoir", "ah-VWAHR", "have"), ("ça", "sah", "this")),
                      chunk(("en", "ahn", "in"), ("grand,", "GRAHN", "large"))]
            meaning = "Could I have this in a large, please?"
        return build([FR_OPEN, *middle, FR_PLEASE], meaning, "Say “bonjour” first. In France this is expected before a question.")
    if target == "th-TH":
        if not answers:
            return {"status": "questions", "questions": [{"id": "speaker_form", "question": "Which polite ending do you use for yourself?", "options": [
                {"label": "krap", "detail": "Usually used by men"}, {"label": "ka", "detail": "Usually used by women"}]}]}
        end = ("ครับ", "krap") if "krap" in picked else ("คะ", "ka")
        return build([chunk(("ขอ", "kor", "may I"), ("สั่ง", "sang", "order")),
                      chunk(("อันนี้", "an nee", "this one")),
                      chunk(("ไซซ์", "sai", "size"), ("ใหญ่", "yai", "large")),
                      chunk(("ได้", "dai", "can"), ("ไหม", "mai", "(question)"), (*end, "(polite ending)"))],
                     "May I order this one in a large size?", "You can point at the item when you say “an nee”.", "")
    return None


SCORES = {"est-ce": 91, "que": 88, "je": 84, "pourrais": 58, "s'il": 90, "vous": 93, "plaît": 76,
          "ขอ": 90, "สั่ง": 72, "อันนี้": 88, "ไซซ์": 83, "ใหญ่": 55, "ได้": 85, "ไหม": 81, "ครับ": 89, "คะ": 89}
THAI = "ขอ|สั่ง|อันนี้|ไซซ์|ใหญ่|ได้|ไหม|ครับ|คะ"
COACH = {"fr-FR": {"word": "pourrais", "phonetic": "poo-REH",
                   "tip": "The French R is made at the back of the throat, like a very soft gargle. Keep the tip of your tongue down."},
         "th-TH": {"word": "ใหญ่", "phonetic": "yai",
                   "tip": "Say “yai” so it rhymes with “eye”. Start with a low voice and keep it low."}}


def syllables(word):
    """A rough length for a word, used to guess how long it takes to say."""
    if re.search("[\u0e00-\u0e7f]", word):
        return 2 if word == "อันนี้" else 1
    vowels = len(re.findall("[aeiouyàâçéèêëîïôûù]+", word))
    return max(0.6, vowels - (0.5 if word.endswith("e") and vowels > 1 else 0))


def find_words(audio, words):
    """Guess where each word is from loudness alone: cut at quiet moments, near the expected lengths."""
    levels = audio.loudness()
    if not levels or max(levels) < 60:
        return None
    quiet = scoring.quiet_level(levels)
    loud = [i for i, v in enumerate(levels) if v > quiet]
    if not loud:
        return None
    first, last = loud[0], loud[-1] + 1
    voiced = [0]  # Voiced time so far, so that pauses do not count as part of a word.
    for v in levels:
        voiced.append(voiced[-1] + (v > quiet))
    peak = sorted(levels)[len(levels) * 9 // 10] or 1
    spots = [first] + [i for i in range(first + 3, last - 3) if levels[i] <= min(levels[i - 2:i + 3])] + [last]
    share = [syllables(w) for w in words]
    expected = [(voiced[last] - voiced[first]) * s / sum(share) for s in share]
    best = {0: (0.0, [first])}  # spot index -> (cost, cuts so far)
    for want in expected:
        step = {}
        for j in range(1, len(spots)):
            for i, (cost, cuts) in best.items():
                if i >= j:
                    continue
                length = voiced[spots[j]] - voiced[spots[i]]
                if length < 4:
                    continue
                edge = 0 if spots[j] == last else min(1, levels[spots[j]] / peak)
                total = cost + 2 * math.log(length / want) ** 2 + 1.5 * edge
                if j not in step or total < step[j][0]:
                    step[j] = (total, cuts + [spots[j]])
        best = step
    if len(spots) - 1 not in best:
        return None
    cuts = best[len(spots) - 1][1]
    return [(a * scoring.HOP, b * scoring.HOP) for a, b in zip(cuts, cuts[1:])]


def recognise(audio, text, target):
    """Pretend to be Azure: fixed scores, but word positions guessed from the real recording."""
    words = re.findall(THAI if target == "th-TH" else r"[\w'-]+", text.lower())
    spans = find_words(audio, words)
    if not spans:
        return {"RecognitionStatus": "InitialSilenceTimeout"}
    scored = [{"Word": w, "AccuracyScore": SCORES.get(w, 85), "ErrorType": "None",
               "Offset": a * 1e7, "Duration": (b - a) * 1e7} for w, (a, b) in zip(words, spans)]
    return {"RecognitionStatus": "Success", "NBest": [{
        "PronScore": sum(w["AccuracyScore"] for w in scored) / max(1, len(scored)), "Words": scored}]}
