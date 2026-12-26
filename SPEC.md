# Say It: revised spec

**Goal:** type what you want to say, get a natural translation you can read aloud, hear it, and practise it.

## Flow
1. **Write.** `I speak` → `What do you want to say?` → `Translate to`. One button.
2. **Check, only if needed.** Claude asks only when the answer would change the translation. One question on screen at a time, three at most, and every question has "Not sure, pick for me".
3. **Say it.** Translation, simple phonetics, meaning, Listen / Listen slowly, then practise and get a score.

## What changed from the original idea, and why
| Original | Revised | Why |
|---|---|---|
| Ask about formality and gender | Ask only if it changes the words. Also ask about the *speaker's* word form | German and French need "you" formality. Thai endings (krap / ka) depend on the speaker, not the listener |
| Gender question | Options show the actual words, and the choice is remembered per language | Clearer, does not assume identity, never asked twice |
| A robot voice | Human-like Azure voices you can choose. Your gender is asked once, and voices that match it come first | Hearing a voice like yours is easier to copy. Any other voice can still be picked |
| Phonetics | Full line plus small chunks, each with its meaning and its own Listen button | Short pieces are easier to hold in memory |
| A score | One recording. Azure scores every word in it, and pieces with a low score are heard a second time on their own. The result is one strip: the English for each word, the correct voice, then the person's voice. Tapping a word also offers to record it alone. Then **one** thing to work on | A long list of faults is overwhelming |
| Native language dropdown | English (US, UK, Australia) for now | Changes the phonetic spelling. Other native languages also need the interface translated |

## ADHD and autism friendly rules
- One decision at a time, and the step you are on is always shown.
- Literal wording. No idioms, jokes, streaks, timers or pressure.
- Nothing moves, plays or records by itself. Recording is press to start, press to stop.
- Colour never carries meaning alone. Every score has a word next to it.
- Errors say what happened and what to do, and never delete typed text.
- Calm palette, light and dark, large targets, full keyboard use.

## Languages
French, Thai, Japanese, German, Spanish (Spain, Mexico), Italian, Portuguese (Brazil), Korean, Mandarin, Dutch, Swedish, Polish, Hindi, Vietnamese. All are on Azure's pronunciation assessment list.

## Speed
- The sentence is shown as soon as Claude has written it. The meaning and the word-by-word parts are added below it, so nothing already on screen moves.
- Translating starts when typing pauses for 0.6 seconds, at most 3 times for one phrase. These early requests may use only half of each limit. If one fails, the normal request runs and nothing is shown.
- Smaller Claude models were timed too. They were not reliably faster here, and their wording was less natural.
- The start-up settings are kept near visitors by Vercel, so the page does not wait for the server.

## Saved phrases
- Phrases are saved in the browser: all starred ones, and the 50 newest others. Starred ones come first.
- Typing a saved phrase again opens it at once, with no cost. "Translate again" asks Claude for a new one.
- Delete happens at once and offers Undo, with no countdown. Deleting everything needs a second press.
- A sound that was played once is kept, so playing it again does not use Azure.

## Limits
- Azure gives sound-by-sound names only for US English and Mandarin. Here you get word scores.
- Azure rates intonation (prosody) only for US English, so there is no separate tone score for Thai, Mandarin or Vietnamese.
- HD voices, the most human ones, exist only in some languages and Azure regions. The app lists what your region offers, and they can cost more than standard voices.
- Claude never hears the recording. Its tip is based on the word scores.
- Cuts use Azure's own word times plus a small margin. In fluent speech words share sounds, so some clips can still start or end slightly inside a neighbour.
- The voice's word blocks are cut from the full sentence, because a word said alone can sound different (Japanese は is "wa" in a sentence but "ha" alone). This uses 1 more Azure request per sentence and voice.
- Words shorter than 0.12 seconds share a block with a neighbour, such as "un petit".
- One recording can be up to 25 seconds (Azure's limit is 30).
- Azure sometimes scores a well-spoken word very low. When a word scores below 60, its piece is heard again and the word keeps the better score.
- Azure's free tier allows about 20 requests a minute. Voices and scoring share this. A recording uses 1, or 2 when a word scores low. All low pieces go in that one extra request.
