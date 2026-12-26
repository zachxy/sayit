"use strict";
const $ = (id) => document.getElementById(id);
const view = $("view");
const MAX_SECONDS = 25;
const MAX_WORD_SECONDS = 6;

let config;
let run = 0;            // Goes up whenever the person starts over, so late replies are ignored.
let job = {};           // The current sentence: text, from, to, answers, queue, result
let player = null;      // Audio that is playing now
let recorder = null;    // Active recording
let busy = false;       // True from pressing a record button until the score is shown
let myRecording = null; // The last attempt, decoded so parts of it can be played
const sounds = new Map();

/* Small helpers */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key in node) node[key] = value; else node.setAttribute(key, value);
  }
  node.append(...children.filter((c) => c != null));
  return node;
}

const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem("sayit." + key)) ?? fallback; } catch { return fallback; } },
  // Returns false if the browser would not save it (full, or a private window).
  set(key, value) { try { localStorage.setItem("sayit." + key, JSON.stringify(value)); return true; } catch { return false; } },
};

async function api(path, options) {
  let response;
  try { response = await fetch(path, options); }
  catch { throw new Error(["localhost", "127.0.0.1"].includes(location.hostname)
    ? "The app is not answering. Check that it is still running in the terminal window."
    : "The app is not answering. Check your internet connection, then try again."); }
  if (response.ok) return response;
  const data = await response.json().catch(() => ({}));
  if (typeof data.error === "string") throw new Error(data.error);
  // Vercel's firewall answers with its own page, not with a message from the app.
  throw new Error(response.status === 429 ? "You are going fast. Wait one minute, then try again." : "Something went wrong. Please try again.");
}
const post = (path, data) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });

// Reads an answer that arrives in steps, one line of JSON each. Returns the last step.
async function readSteps(response, onStep) {
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let waiting = "", last = null;
  for (;;) {
    const { done, value } = await reader.read();
    waiting += decoder.decode(value, { stream: !done });
    const parts = waiting.split("\n");
    waiting = parts.pop();
    for (const part of parts) {
      last = JSON.parse(part);
      if (last.error) throw new Error(last.error);
      onStep(last);
    }
    if (done) break;
  }
  if (!last || last.status === "partial") throw new Error("The answer was cut off. Please try again.");
  return last;
}

const say = (message) => { $("status").textContent = message; };
function showError(error) {
  $("error").hidden = !error;
  $("error").textContent = error ? error.message : "";
}

function setStep(step) {
  for (const li of $("steps").children) {
    if (li.dataset.step === step) li.setAttribute("aria-current", "step"); else li.removeAttribute("aria-current");
  }
}

function show(...nodes) {
  view.replaceChildren(...nodes);
  const heading = view.querySelector("h2");
  if (heading) { heading.tabIndex = -1; heading.focus(); }
}

/* Step 1: write */

function goToWrite() {
  run++;
  stopEverything();
  say(""); showError(null); setStep("write");
  view.replaceChildren();
  $("summary").hidden = true;
  $("write").hidden = false;
  $("star").hidden = true;
  lastDeleted = null;
  showHistory();
  $("go").disabled = false;
  $("text").focus();
}

$("change").onclick = goToWrite;
$("text").oninput = () => {
  const left = config.max_text - $("text").value.length;
  $("count").hidden = left > 60;
  $("count").textContent = left >= 0 ? `${left} characters left` : `${-left} characters too long`;
  prepareSoon();
};
$("to").onchange = $("from").onchange = () => prepareSoon();
$("go").onpointerenter = $("go").onfocus = () => prepare();
$("text").onkeydown = (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) $("write").requestSubmit();
};

$("write").onsubmit = (e) => {
  e.preventDefault();
  const text = $("text").value.trim();
  if (!text) { showError(new Error("There is no text yet. Type what you want to say.")); $("text").focus(); return; }
  const to = $("to").value, from = $("from").value;
  store.set("to", to); store.set("from", from);
  const same = savedPhrase(text, from, to);
  if (same) return openPhrase(same);
  startTranslating(text, from, to);
};

const savedPhrase = (text, from, to) => phrases.find((p) => p.to === to && p.from === from && plain(p.text) === plain(text));

// The person's word form for a language, such as krap or ka, if they chose one before.
function savedAnswers(to) {
  const form = store.get("forms", {})[to];
  return form ? [{ ...form, saved: true }] : [];
}

function startTranslating(text, from, to) {
  job = { text, to, from, answers: savedAnswers(to), queue: [] };
  run++;
  if (store.get("gender", "")) return translate(false);
  askGender();
  prepare(job); // Claude works while the person answers.
}

/* Getting ready early: starts translating when typing pauses, so there is little or no wait later */

const PAUSE = 600;       // Milliseconds without typing
const EARLY_TRIES = 3;   // For one phrase, so slow typing does not cost much
let ahead = null, earlyTries = 0, pauseTimer = 0;

const requestData = ({ text, from, to, answers }, final) =>
  ({ text, from, to, answers: answers.map(({ question, answer }) => ({ question, answer })), final });

function requestTranslation(wanted, final, early) {
  const data = requestData(wanted, final);
  const stop = new AbortController();
  const request = { key: JSON.stringify(data), step: null, onStep: null, cancel: () => stop.abort() };
  request.result = api("/api/translate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...data, early }), signal: stop.signal })
    .then((response) => readSteps(response, (step) => { request.step = step; request.onStep?.(step); }));
  return request;
}

function dropAhead() {
  ahead?.cancel();
  ahead = null;
}

function prepareSoon() {
  clearTimeout(pauseTimer);
  pauseTimer = setTimeout(prepare, PAUSE);
}

function prepare(wanted) {
  clearTimeout(pauseTimer);
  if (!wanted) {
    if ($("write").hidden || config.demo || store.get("early", "on") === "off") return;
    const text = $("text").value.trim(), from = $("from").value, to = $("to").value;
    if (text.length < 3 || text.length > config.max_text || savedPhrase(text, from, to)) return;
    if (earlyTries >= EARLY_TRIES) return;
    wanted = { text, from, to, answers: savedAnswers(to) };
  }
  if (ahead?.key === JSON.stringify(requestData(wanted, false))) return;
  dropAhead();
  earlyTries++;
  const request = ahead = requestTranslation(wanted, false, true);
  // If it fails, say nothing: the normal request runs when the person presses Translate.
  request.result.catch(() => { if (ahead === request) ahead = null; });
}

function showSummary() {
  $("write").hidden = true;
  $("history").hidden = true;
  $("summary").hidden = false;
  $("summary-text").textContent = `“${job.text}”`;
  $("summary-lang").textContent = `in ${config.languages[job.to]}`;
}

// Asked once, before the first translation.
function askGender() {
  showSummary(); setStep("check"); showError(null);
  const choose = (value) => { setGender(value); view.replaceChildren(); translate(false); };
  show(el("div", { className: "panel" },
    el("h2", { textContent: "What is your gender?" }),
    el("p", { textContent: "The app uses this to choose a voice like yours. You can pick a different voice later." }),
    el("div", { className: "options" },
      el("button", { textContent: "Woman", onclick: () => choose("Female") }),
      el("button", { textContent: "Man", onclick: () => choose("Male") }),
      el("button", { className: "quiet", textContent: "Another gender, or I would rather not say", onclick: () => choose("any") })),
    el("p", { className: "hint", textContent: "You are asked this once. It stays on this device, and you can change it in Settings." })));
}

async function translate(final) {
  const mine = run;
  showError(null);
  say("Translating.");
  $("go").disabled = true;
  clearTimeout(pauseTimer);
  earlyTries = 0;
  // Shows the sentence as soon as it is ready. The word-by-word parts follow.
  const onStep = (step) => {
    if (mine !== run || step.status !== "partial") return;
    say("");
    showSummary();
    job.result = step;
    showResult();
  };
  const follow = (request) => {
    request.onStep = onStep;
    if (request.step) onStep(request.step);
    return request.result;
  };
  try {
    const ready = ahead?.key === JSON.stringify(requestData(job, final)) ? ahead : null;
    if (!ready) dropAhead();
    ahead = null;
    const now = () => follow(requestTranslation(job, final, false));
    const result = await (ready ? follow(ready).catch((error) => { if (mine !== run) throw error; return now(); }) : now());
    if (mine !== run) return;
    say("");
    showSummary();
    if (result.status === "questions") {
      job.queue = result.questions; job.position = 0;
      askQuestion();
    } else {
      const shown = job.result?.translation === result.translation && job.result.phonetic === result.phonetic && $("rest");
      job.result = result;
      savePhrase();
      if (shown) finishResult(); else showResult();
    }
  } catch (error) {
    if (mine !== run) return;
    say(""); showError(error);
    if ($("write").hidden) {
      $("star").hidden = true;
      show(el("div", { className: "row" }, el("button", { className: "main", textContent: "Try again", onclick: () => { view.replaceChildren(); translate(final); } })));
    }
  } finally {
    if (mine === run) $("go").disabled = false;
  }
}

/* Step 2: check, one question at a time */

function askQuestion() {
  setStep("check");
  const q = job.queue[job.position], total = job.queue.length;
  const answer = (label, detail) => {
    const saved = { question: q.question, answer: detail ? `${label} (${detail})` : label };
    job.answers = job.answers.slice(0, job.base + job.position).concat(saved);
    if (q.id === "speaker_form" && label !== "not sure") {
      store.set("forms", { ...store.get("forms", {}), [job.to]: { ...saved, label } });
    }
    job.position++;
    if (job.position < total) askQuestion();
    else { view.replaceChildren(); translate(true); }
  };
  if (job.position === 0) job.base = job.answers.filter((a) => a.saved).length;
  show(el("div", { className: "panel" },
    total > 1 ? el("p", { className: "hint", textContent: `Question ${job.position + 1} of ${total}` }) : null,
    el("h2", { textContent: q.question }),
    el("div", { className: "options" },
      ...q.options.map((o) => el("button", { onclick: () => answer(o.label, o.detail) }, o.label, o.detail ? el("span", { textContent: o.detail }) : null)),
      el("button", { className: "quiet", textContent: "Not sure, pick for me", onclick: () => answer("not sure") })),
    q.id === "speaker_form" ? el("p", { className: "hint", textContent: "The app remembers this on this device. You can clear it in Settings." }) : null,
    job.position > 0 ? el("div", {}, el("button", { className: "quiet", textContent: "Back", onclick: () => { job.position--; askQuestion(); } })) : null));
}

/* Saved phrases: kept only in this browser */

const KEEP = 50; // Phrases without a star. Starred ones are never removed automatically.
const SHOW = 5;
let phrases = [], lastDeleted = null, showAll = false;
const plain = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const phrasesKey = () => (config.demo ? "phrases.demo" : "phrases");

function writePhrases() {
  let extra = phrases.filter((p) => !p.starred).length - KEEP;
  for (let i = phrases.length - 1; i >= 0 && extra > 0; i--) if (!phrases[i].starred) { phrases.splice(i, 1); extra--; }
  // If the browser is full, let go of the oldest phrases without a star.
  while (!store.set(phrasesKey(), phrases)) {
    const oldest = phrases.map((p) => p.starred).lastIndexOf(false);
    if (oldest < 1) break;
    phrases.splice(oldest, 1);
  }
}

function savePhrase() {
  const { text, from, to, answers, result } = job;
  // The same words can have two meanings, so only an identical translation replaces an older one.
  const old = phrases.find((p) => p.to === to && p.from === from && plain(p.text) === plain(text) && p.result.translation === result.translation);
  phrases = phrases.filter((p) => p !== old);
  job.phrase = { id: old?.id || crypto.randomUUID(), text, from, to, answers, result, starred: old?.starred || false };
  phrases.unshift(job.phrase);
  writePhrases();
}

function openPhrase(phrase) {
  run++;
  stopEverything(); showError(null); say("");
  lastDeleted = null;
  job = { text: phrase.text, from: phrase.from, to: phrase.to, answers: phrase.answers, queue: [], result: phrase.result, phrase, reopened: true };
  phrases = [phrase, ...phrases.filter((p) => p !== phrase)];
  writePhrases();
  showSummary();
  showResult();
}

function setStar(phrase, starred) {
  phrase.starred = starred;
  writePhrases();
}

function starButton(button, phrase) {
  button.textContent = phrase.starred ? "★ Starred" : "☆ Star";
  button.setAttribute("aria-pressed", phrase.starred);
  button.setAttribute("aria-label", `Star: ${phrase.text}`);
}

$("star").onclick = () => { setStar(job.phrase, !job.phrase.starred); starButton($("star"), job.phrase); };

function deletePhrase(phrase) {
  lastDeleted = { phrase, index: phrases.indexOf(phrase) };
  phrases = phrases.filter((p) => p !== phrase);
  writePhrases();
  showHistory();
  $("undo").focus();
}

function phraseRow(phrase) {
  const star = el("button", { className: "quiet", onclick: () => {
    setStar(phrase, !phrase.starred);
    showHistory();
    document.querySelector(`[data-id="${phrase.id}"] button:nth-of-type(2)`)?.focus();
  } });
  starButton(star, phrase);
  return el("li", { "data-id": phrase.id },
    el("button", { className: "open", onclick: () => openPhrase(phrase) },
      phrase.text, el("span", {}, `${config.languages[phrase.to] || phrase.to}: `, el("span", { className: "inline", lang: phrase.to, textContent: phrase.result.translation }))),
    star,
    el("button", { className: "quiet", textContent: "Delete", "aria-label": `Delete: ${phrase.text}`, onclick: () => deletePhrase(phrase) }));
}

function showHistory() {
  const box = $("history"), starred = phrases.filter((p) => p.starred), recent = phrases.filter((p) => !p.starred);
  box.hidden = !phrases.length && !lastDeleted;
  const list = (title, items) => items.length ? [el("h2", { textContent: title }), el("ul", { className: "phrases" }, ...items.map(phraseRow))] : [];
  box.replaceChildren(
    ...(lastDeleted ? [el("p", { className: "undo", role: "status" }, el("span", { textContent: `Deleted “${lastDeleted.phrase.text}”.` }),
      el("button", { id: "undo", textContent: "Undo", onclick: () => {
        phrases.splice(lastDeleted.index, 0, lastDeleted.phrase);
        const { id } = lastDeleted.phrase;
        lastDeleted = null; writePhrases(); showHistory();
        document.querySelector(`[data-id="${id}"] button`)?.focus();
      } }))] : []),
    ...list("Starred phrases", starred),
    ...list("Recent phrases", showAll ? recent : recent.slice(0, SHOW)),
    ...(recent.length > SHOW ? [el("div", {}, el("button", { className: "quiet", textContent: showAll ? "Show fewer" : `Show ${recent.length - SHOW} more`, onclick: () => { showAll = !showAll; showHistory(); } }))] : []));
}

/* Saved sounds: a sound that was played once does not use Azure again */

const soundUrl = (voice, text) => `/saved-sound/${encodeURIComponent(voice)}/${encodeURIComponent(text)}`;

async function getSound(voice, text, to) {
  const box = await window.caches?.open("sayit-sounds").catch(() => null);
  const saved = await box?.match(soundUrl(voice, text));
  if (saved) return saved.blob();
  say("Getting the sound.");
  const response = await post("/api/speak", { text, to, voice });
  await box?.put(soundUrl(voice, text), response.clone()).catch(() => {}); // Full: it still plays.
  return response.blob();
}

// The sentence said by the voice, and where each word is in it. A word cut from its sentence keeps the right sound.
// It uses the sound that Listen already saved, so it costs one Azure request for each sentence and voice.
const sentences = new Map();
function sentenceWords(voice, to) {
  const text = job.result.translation, pieces = wordLists(), url = `${soundUrl(voice, text)}?words`;
  if (!sentences.has(url)) {
    const loading = (async () => {
      const box = await window.caches?.open("sayit-sounds").catch(() => null);
      const known = await box?.match(soundUrl(voice, text)) && await box.match(url); // Times only fit the sound they came from.
      const { audio, wav } = await toWav(await getSound(voice, text, to));
      if (known) return { audio, words: await known.json() };
      const response = await sendSound("/api/find-words", to, text, pieces, wav);
      if (await box?.match(soundUrl(voice, text))) await box.put(url, response.clone()).catch(() => {});
      return { audio, words: await response.json() };
    })();
    sentences.set(url, loading);
    loading.catch(() => sentences.delete(url)); // Try again on the next press.
  }
  return sentences.get(url);
}

function sendSound(path, to, text, pieces, wav) {
  const header = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify({ text, pieces }))));
  return api(`${path}?to=${to}`, { method: "POST", headers: { "Content-Type": "audio/wav", "X-Practice": header }, body: wav });
}

// One word of that sentence as its own sound, or null if the word was not found in it.
async function wordSound(voice, to, word) {
  const { words, audio } = await sentenceWords(voice, to), rate = audio.sampleRate;
  const found = words.filter((w) => w.last >= word.first && w.first <= word.last);
  if (!found.length) return null;
  const cut = audio.getChannelData(0).slice(Math.min(...found.map((w) => w.start)) * rate, Math.max(...found.map((w) => w.end)) * rate);
  const fade = rate * 0.01; // Stops a cut word from clicking.
  return URL.createObjectURL(wavFile(cut.map((s, i) => s * Math.min(1, i / fade, (cut.length - i) / fade)), rate));
}

// Removes sounds that no saved phrase uses any more.
async function tidySounds() {
  const box = await window.caches?.open("sayit-sounds").catch(() => null);
  if (!box) return;
  const known = ["phrases", "phrases.demo"].flatMap((key) => store.get(key, []));
  for (const request of await box.keys()) {
    const [voice, text] = new URL(request.url).pathname.split("/").slice(2).map(decodeURIComponent);
    if (!known.some((p) => voice.startsWith(p.to) && p.result.translation.includes(text))) await box.delete(request);
  }
}

/* Step 3: say it */

function showResult() {
  setStep("say");
  const r = job.result;
  const text = (props) => el("p", { ...props });
  show(
    el("div", { className: "panel" },
      el("h2", { textContent: `Say this in ${config.languages[job.to]}` }),
      text({ className: "translation", lang: job.to, textContent: r.translation }),
      text({ className: "phonetic", textContent: r.phonetic }),
      el("div", { className: "row" },
        el("button", { className: "main", textContent: "Listen", onclick: () => play(r.translation) }),
        el("button", { textContent: "Listen slowly", onclick: () => play(r.translation, true) })),
      voicePicker(),
      el("div", { id: "rest", className: "rest" }, el("p", { className: "hint", textContent: "Getting the meaning and the practice." }))),
    el("div", { className: "panel", id: "practice", hidden: true }));
  if (r.chunks) finishResult();
}

// Adds the parts that arrive after the sentence. Nothing above them moves.
function finishResult() {
  const r = job.result;
  const text = (props) => el("p", { ...props });
  $("star").hidden = false;
  starButton($("star"), job.phrase);
  $("rest").replaceChildren(...[
      text({ textContent: `This means: ${r.meaning}` }),
      r.chunks.length > 1 ? el("details", {},
        el("summary", { className: "more", textContent: "Learn it in small pieces" }),
        el("ul", { className: "chunks" }, ...r.chunks.map((c) => el("li", {},
          el("button", { className: "quiet", textContent: "Listen", "aria-label": `Listen to ${c.phonetic}`, onclick: () => play(c.text, true) }),
          el("div", {}, el("b", { lang: job.to, textContent: c.text }), el("div", { className: "say", textContent: c.phonetic }), el("div", { className: "hint", textContent: c.meaning })))))) : null,
      r.note ? text({ className: "note", textContent: r.note }) : null,
      job.reopened ? el("div", { className: "note again" }, el("span", { textContent: "This is your saved translation." }),
        el("button", { className: "quiet", textContent: "Translate again", onclick: () => { view.replaceChildren(); $("star").hidden = true; startTranslating(job.text, job.from, job.to); } })) : null,
  ].filter(Boolean));
  $("practice").hidden = false;
  showPractice();
}

/* Voices */

const voiceLists = new Map();
function loadVoices(to) {
  if (!voiceLists.has(to)) {
    const list = api(`/api/voices?to=${to}`).then((r) => r.json());
    list.catch(() => voiceLists.delete(to));
    voiceLists.set(to, list);
  }
  return voiceLists.get(to);
}

function setGender(value) {
  store.set("gender", value);
  store.set("voices", {}); // Go back to a voice that matches the new choice.
  $("gender").value = value;
}

async function chosenVoice(to) {
  const list = await loadVoices(to), gender = store.get("gender", "");
  const saved = store.get("voices", {})[to];
  return list.find((v) => v.id === saved) || list.find((v) => v.gender === gender) || list[0];
}

function voicePicker() {
  const to = job.to;
  const select = el("select", { id: "voice" });
  select.onchange = () => {
    store.set("voices", { ...store.get("voices", {}), [to]: select.value });
    play(job.result.translation);
  };
  fillVoices(select, to);
  return el("div", { className: "field voice" },
    el("label", { htmlFor: "voice", textContent: "Voice" }), select,
    el("p", { className: "hint", textContent: config.azure ? "Choosing a voice plays the sentence."
      : "These human-like voices need Azure. Until it is set up, you hear your browser's own voice, which can sound robotic and may not match your gender." }));
}

async function fillVoices(select, to) {
  try {
    const list = await loadVoices(to), current = await chosenVoice(to), gender = store.get("gender", "");
    const kind = { Female: "woman", Male: "man" };
    const option = (v) => new Option(`${v.name}, ${kind[v.gender] || "neutral"}${v.hd ? ", most human" : ""}`, v.id);
    const matching = list.filter((v) => v.gender === gender), others = list.filter((v) => v.gender !== gender);
    if (matching.length) {
      select.replaceChildren(el("optgroup", { label: "Matches your gender" }, ...matching.map(option)), el("optgroup", { label: "Other voices" }, ...others.map(option)));
    } else select.replaceChildren(...list.map(option));
    select.value = current.id;
  } catch (error) { showError(error); }
}

/* Listening */

function stopPlaying() {
  if (player) { player.pause(); player = null; }
  document.querySelectorAll(".playing").forEach((b) => b.classList.remove("playing"));
  if ("speechSynthesis" in window) speechSynthesis.cancel();
}

async function play(text, slow = false, block = null, word = null) {
  if (recorder) return; // Do not record our own voice.
  const mine = run, to = job.to;
  stopPlaying(); showError(null); say("");
  if (!config.azure) return playWithBrowser(text, to, slow, block);
  // Phones only allow sound that starts during a press, so start with silence and add the real sound when it is ready.
  speakerTag.src = SILENCE;
  speakerTag.play().catch(() => {});
  try {
    const voice = (await chosenVoice(to)).id;
    if (mine !== run) return;
    const key = [voice, word ? `${job.result.translation}|${word.first}-${word.last}` : text].join("|");
    if (!sounds.has(key)) {
      if (word) say("Getting the sound.");
      const cut = word && await wordSound(voice, to, word);
      sounds.set(key, cut || URL.createObjectURL(await getSound(voice, text, to)));
    }
    if (mine !== run || recorder) return;
    say("");
    await playUrl(sounds.get(key), block, slow ? 0.7 : 1);
  } catch (error) {
    if (mine === run) { say(""); showError(error); }
  }
}

// Outlines the block while its sound plays.
function mark(block) {
  if (!block) return () => {};
  block.classList.add("playing");
  return () => block.classList.remove("playing");
}

const speakerTag = new Audio();
const SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";

async function playUrl(url, block, speed = 1) {
  stopPlaying();
  player = speakerTag;
  player.src = url;
  player.playbackRate = speed; // Browsers keep the pitch the same.
  player.onended = mark(block);
  try { await player.play(); }
  catch (error) { if (error.name !== "AbortError") throw new Error("The sound could not play. Please press the button again."); }
}

// Plays the person's own recording: all of it, or only the part from start to end (seconds).
let speaker = null;
async function playMine(block, start = 0, end = myRecording.duration, sound = myRecording) {
  if (recorder) return;
  stopPlaying(); showError(null); say("");
  speaker ??= new AudioContext();
  const source = speaker.createBufferSource(), volume = speaker.createGain();
  source.buffer = sound;
  source.connect(volume).connect(speaker.destination);
  source.onended = mark(block);
  player = { pause: () => { source.onended = null; source.stop(); } };
  await speaker.resume();
  // A very short fade in and out, so a cut word does not click.
  const now = speaker.currentTime, length = Math.max(0.05, end - start);
  volume.gain.setValueAtTime(0, now);
  volume.gain.linearRampToValueAtTime(1, now + 0.015);
  volume.gain.setValueAtTime(1, now + length - 0.015);
  volume.gain.linearRampToValueAtTime(0, now + length);
  source.start(now, start, length);
}

function playWithBrowser(text, to, slow, block) {
  const voices = "speechSynthesis" in window ? speechSynthesis.getVoices() : [];
  // Prefer the browser's better voices, and avoid the joke and old robotic ones.
  const quality = (v) => /premium|enhanced|natural|siri|google/i.test(v.name) ? 0 : /^(eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley)\b/i.test(v.name) ? 2 : 1;
  const exact = (v) => (v.lang.replace("_", "-") === to ? 0 : 1);
  const voice = voices.filter((v) => v.lang.startsWith(to.slice(0, 2))).sort((a, b) => exact(a) - exact(b) || quality(a) - quality(b))[0];
  if (!voice) return showError(new Error(`Azure Speech is not set up, and this browser has no ${config.languages[to]} voice.`));
  const speech = new SpeechSynthesisUtterance(text);
  Object.assign(speech, { voice, lang: voice.lang, rate: slow ? 0.6 : 1 });
  speech.onend = mark(block);
  speechSynthesis.speak(speech);
  say("Azure Speech is not set up, so this is your browser's own voice.");
}

/* Practising */

function stopEverything() {
  stopPlaying();
  if (recorder) { recorder.cancelled = true; recorder.stop(); }
  busy = false;
  myRecording = null;
}

function showPractice() {
  $("practice").replaceChildren(
    el("h2", { textContent: "Practise saying it" }),
    el("p", { textContent: "Press Start, say the sentence, then press Stop. You can try as many times as you like." }),
    el("div", { className: "row" }, el("button", { className: "main", id: "record", textContent: "Start recording", onclick: recordSentence })),
    el("p", { className: "hint", textContent: `Recording stops by itself after ${MAX_SECONDS} seconds.` }));
}

// Only one recording at a time, so the other record buttons are switched off meanwhile.
function setBusy(value) {
  busy = value;
  for (const b of view.querySelectorAll("#record, .record-word")) b.disabled = value;
}

// Records until the button is pressed again, then scores the sound against `text`.
async function record(button, { text, pieces, seconds, prompt, checking, done }) {
  if (busy) return;
  const mine = run, label = button.textContent;
  stopPlaying(); showError(null); say("");
  setBusy(true);
  const finish = (error) => {
    if (mine !== run) return;
    say(""); setBusy(false);
    button.textContent = label;
    button.onclick = again;
    if (error) showError(error);
  };
  const again = button.onclick;
  let stream;
  try {
    if (!navigator.mediaDevices || !window.MediaRecorder) throw new Error("This browser cannot record. Try the newest Chrome, Edge, Firefox or Safari.");
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    if (error.name === "NotAllowedError") error = new Error("The microphone is blocked. Allow it in the browser's settings for this page, then press the button again.");
    else if (error.name === "NotFoundError") error = new Error("No microphone was found. Connect one, then press the button again.");
    return finish(error);
  }
  if (mine !== run) return stream.getTracks().forEach((t) => t.stop());
  const parts = [], active = new MediaRecorder(stream);
  recorder = active;
  active.ondataavailable = (e) => parts.push(e.data);
  const stop = () => active.state === "recording" && active.stop();
  const limit = setTimeout(stop, seconds * 1000);
  active.onstop = async () => {
    clearTimeout(limit);
    stream.getTracks().forEach((t) => t.stop());
    recorder = null;
    if (active.cancelled || mine !== run) return;
    button.disabled = true;
    button.textContent = "Checking";
    say(checking);
    try {
      const { sound, wav } = await toWav(new Blob(parts, { type: active.mimeType }));
      const result = await (await sendSound("/api/assess", job.to, text, pieces, wav)).json();
      if (mine !== run) return;
      finish();
      done(result, sound);
    } catch (error) { finish(error); }
  };
  active.start();
  say(prompt);
  button.disabled = false;
  button.textContent = "Stop recording";
  button.onclick = stop;
}

const wordLists = () => job.result.chunks.map((c) => c.words.map((w) => w.text));

function recordSentence(e) {
  record(e.currentTarget, {
    text: job.result.translation, pieces: wordLists(), seconds: MAX_SECONDS,
    prompt: "Recording. Say the sentence now.", checking: "Checking your words. This can take a few seconds.",
    done(result, sound) { myRecording = sound; showScore(result); },
  });
}

// Records one word on its own, so its clip has no neighbours. Updates that word's block.
function recordWord(e, word) {
  record(e.currentTarget, {
    text: word.text, pieces: [[word.text]], seconds: MAX_WORD_SECONDS,
    prompt: `Recording. Say only “${word.text}” now.`, checking: `Checking “${word.text}”.`,
    done(result, sound) {
      const heard = result.words.find((w) => w.kind === "said");
      if (!heard) return showError(new Error("The word was not heard. Please record it again."));
      Object.assign(word, { score: heard.score, start: heard.start, end: heard.end, kind: "said", sound });
      const old = word.column;
      old.replaceWith(column(word));
      choose(word);
      word.column.querySelector(".mine").focus();
    },
  });
}

// Azure needs 16 kHz mono WAV, so convert whatever the browser recorded.
async function toWav(blob) {
  const context = new AudioContext();
  let audio;
  try { audio = await context.decodeAudioData(await blob.arrayBuffer()); }
  catch { throw new Error("The recording was empty. Please record again."); }
  finally { context.close(); }
  const rate = 16000, offline = new OfflineAudioContext(1, Math.ceil(audio.duration * rate), rate);
  const source = offline.createBufferSource();
  source.buffer = audio; source.connect(offline.destination); source.start();
  const sound = await offline.startRendering(), samples = sound.getChannelData(0);
  return { audio, sound, wav: wavFile(samples, rate) };
}

function wavFile(samples, rate) {
  const data = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const word = (at, s) => [...s].forEach((c, i) => data.setUint8(at + i, c.charCodeAt(0)));
  word(0, "RIFF"); data.setUint32(4, 36 + samples.length * 2, true); word(8, "WAVEfmt ");
  data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, 1, true);
  data.setUint32(24, rate, true); data.setUint32(28, rate * 2, true); data.setUint16(32, 2, true); data.setUint16(34, 16, true);
  word(36, "data"); data.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => data.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
  return new Blob([data], { type: "audio/wav" });
}

function rate(score, kind) {
  if (kind === "missed") return ["work", "Not heard"];
  if (kind === "extra") return ["near", "Extra"];
  if (score >= 80) return ["good", "Clear"];
  if (score >= 60) return ["near", "Nearly"];
  return ["work", "Practise"];
}

function showScore(result) {
  const overall = result.score >= 80 ? "Clear" : result.score >= 60 ? "Nearly clear" : "Keep practising";
  const tip = el("div", { className: "tip", role: "status" });
  const known = job.result.chunks.flatMap((c) => c.words);
  const gap = job.result.translation.includes(" ") ? " " : "";
  const words = result.words.map((w) => {
    if (w.kind === "extra") return { ...w, text: w.word, phonetic: "", meaning: "" };
    const parts = known.slice(w.first, w.last + 1);
    const join = (key, by) => parts.map((p) => p[key]).join(by);
    // Punctuation is not spoken, so leave it off the block.
    return { ...w, text: join("text", gap).replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, ""), phonetic: join("phonetic", " "), meaning: join("meaning", " ") };
  });
  $("practice").replaceChildren(
    el("h2", { textContent: "Your score", tabIndex: -1 }),
    el("p", { className: "score" }, el("strong", { textContent: result.score }), el("span", { textContent: `out of 100. ${overall}.` })),
    el("div", { className: "strip" },
      el("div", { className: "column" },
        el("span", { className: "meaning" }),
        el("button", { className: "word correct", onclick: (e) => play(job.result.translation, false, e.currentTarget) }, el("b", { textContent: "Voice" }), el("small", { textContent: "Play all" })),
        el("button", { className: "word all", onclick: (e) => playMine(e.currentTarget) }, el("b", { textContent: "You" }), el("small", { textContent: "Play all" }))),
      ...words.map(column)),
    el("div", { id: "chosen", className: "chosen" }, el("p", { textContent: "Press a top block to hear the correct sound. Press the block below it to hear yourself." })),
    tip,
    el("div", { className: "row" },
      el("button", { className: "main", id: "record", textContent: "Record again", onclick: recordSentence }),
      el("button", { className: "quiet", textContent: "Say something else", onclick: goToWrite })));
  $("practice").querySelector("h2").focus();
  coach(words, tip);
}

// One word: its English meaning, the correct voice, then the person's own voice.
function column(word) {
  const [style, label] = rate(word.score, word.kind);
  const extra = word.kind === "extra", missed = word.kind === "missed";
  const top = extra ? el("div", { className: "word blank" }, el("small", { textContent: "Not needed" }))
    : el("button", { className: "word correct", "aria-label": `Correct voice: ${word.text}, ${word.meaning}`, onclick: (e) => { choose(word); play(word.text, true, e.currentTarget, word); } },
      el("b", { lang: job.to, textContent: word.text }), el("small", { textContent: word.phonetic }));
  const mine = el("button", { className: `word mine ${style}`, onclick: (e) => { choose(word); if (!missed) playMine(e.currentTarget, word.start, word.end, word.sound); } },
    el("b", { lang: job.to, textContent: word.text }), el("small", { textContent: word.kind === "said" ? `${word.score} ${label}` : label }));
  mine.setAttribute("aria-label", `Your voice: ${word.text}, ${mine.lastChild.textContent}`);
  word.column = el("div", { className: "column" }, el("span", { className: "meaning", textContent: word.meaning }), top, mine);
  return word.column;
}

// Shows details for the word that was pressed, in one fixed place under the lines.
function choose(word) {
  if (busy) return;
  document.querySelectorAll(".column.on").forEach((c) => c.classList.remove("on"));
  word.column.classList.add("on");
  const [, label] = rate(word.score, word.kind);
  const about = word.kind === "extra" ? "This word is not in the sentence." : word.kind === "missed" ? "This word was not heard."
    : `Your score is ${word.score}. ${label}.${word.sound ? " Recorded on its own." : ""}`;
  $("chosen").replaceChildren(
    el("p", {}, el("b", { lang: job.to, textContent: word.text }), word.phonetic ? ` (${word.phonetic})` : "", word.meaning ? ` means “${word.meaning}”. ` : ". ", about),
    word.kind === "extra" ? "" : el("button", { className: "record-word", textContent: "Record only this word", onclick: (e) => recordWord(e, word) }));
}

async function coach(words, tip) {
  const mine = run;
  if (!words.some((w) => w.kind !== "extra" && w.score < 80)) {
    tip.append(el("p", { textContent: "Every word was clear. You are ready to say this." }));
    return;
  }
  tip.append(el("h3", { textContent: "One thing to work on" }), el("p", { textContent: "Finding the most useful tip." }));
  try {
    const advice = await (await post("/api/coach", { to: job.to, text: job.result.translation, chunks: job.result.chunks, words: words.map(({ text, score, kind }) => ({ word: text, score, kind })) })).json();
    if (mine !== run) return;
    tip.replaceChildren(el("h3", { textContent: "One thing to work on" }),
      el("p", {}, el("b", { lang: job.to, textContent: advice.word }), ` (${advice.phonetic})`),
      el("p", { textContent: advice.tip }),
      el("div", {}, el("button", { textContent: "Hear this word slowly", onclick: () => play(advice.word, true, null, words.find((w) => w.text === advice.word && w.kind !== "extra")) })));
  } catch {
    if (mine === run) tip.lastChild.textContent = "A tip is not available right now. Press the word with the lowest score to hear it, then record again.";
  }
}

/* Settings and start */

// Deleting everything cannot be undone, so it needs a second press.
$("clear").onclick = async () => {
  const button = $("clear");
  if (!button.dataset.sure) {
    button.dataset.sure = "1";
    button.textContent = "Press again to delete all. This cannot be undone";
    return;
  }
  delete button.dataset.sure;
  phrases = []; lastDeleted = null;
  store.set(phrasesKey(), []);
  await window.caches?.delete("sayit-sounds");
  sounds.clear(); sentences.clear();
  button.textContent = "Deleted";
  goToWrite();
};
document.querySelector(".settings").ontoggle = () => { delete $("clear").dataset.sure; $("clear").textContent = "Delete all phrases and sounds"; };
// Keep two open tabs in step.
window.addEventListener("storage", (e) => {
  if (!config || e.key !== "sayit." + phrasesKey()) return;
  phrases = store.get(phrasesKey(), []);
  if (!$("write").hidden) showHistory();
});

function applyTheme() {
  const choice = $("theme").value;
  const dark = choice === "dark" || (choice === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}
$("theme").value = store.get("theme", "auto");
$("theme").onchange = () => { store.set("theme", $("theme").value); applyTheme(); };
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
applyTheme();
$("gender").value = store.get("gender", "");
$("gender").onchange = () => { setGender($("gender").value); if ($("voice")) fillVoices($("voice"), job.to); };
$("forget").onclick = () => { store.set("forms", {}); setGender(""); if ($("voice")) fillVoices($("voice"), job.to); $("forget").textContent = "Done. Choices forgotten"; setTimeout(() => { $("forget").textContent = "Forget my saved choices"; }, 3000); };

(async () => {
  try {
    config = await (await api("/api/config")).json();
  } catch (error) { return showError(error); }
  $("demo").hidden = !config.demo;
  const fill = (id, entries) => $(id).append(...Object.entries(entries).map(([value, name]) => new Option(name, value)));
  fill("from", config.native); fill("to", config.languages);
  $("from").value = store.get("from", "en-US"); $("to").value = store.get("to", "fr-FR");
  if (config.demo) $("text").value = "Can I order this in a large?";
  if ("speechSynthesis" in window) speechSynthesis.getVoices(); // Starts loading the browser's voices.
  setStep("write");
  phrases = store.get(phrasesKey(), []);
  showHistory();
  tidySounds().catch(() => {});
  $("early").value = store.get("early", "on");
  $("early").onchange = () => { store.set("early", $("early").value); if ($("early").value === "off") { clearTimeout(pauseTimer); dropAhead(); } };
  loadVoices($("to").value).catch(() => {}); // Also wakes the server while the person types.
})();
