// ── DOM refs ──────────────────────────────────────────────
const recordBtn = document.getElementById("recordBtn");
const chatForm = document.getElementById("chatForm");
const chatInput = document.getElementById("chatInput");
const sendBtn = document.getElementById("sendBtn");
const audioPlayer = document.getElementById("audioPlayer");
const ttsToggle = document.getElementById("ttsToggle");
const conversationArea = document.getElementById("conversationArea");

// Immediately stop audio if toggled off mid-speech
ttsToggle.addEventListener("change", () => {
  if (!ttsToggle.checked && audioPlayer && !audioPlayer.paused) {
    audioPlayer.pause();
    audioPlayer.currentTime = 0;
    setStatus("ready", "Ready (Muted)");
  }
});
const emptyState = document.getElementById("emptyState");
const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const waveform = document.getElementById("waveform");

// Upload zone refs
const uploadZone = document.getElementById("uploadZone");
const fileInput = document.getElementById("fileInput");
const uploadBtn = document.getElementById("uploadBtn");
const replaceBtn = document.getElementById("replaceBtn");
const uploadIdle = document.getElementById("uploadIdle");
const uploadTextIdle = document.getElementById("uploadTextIdle");
const uploadProgress = document.getElementById("uploadProgress");
const uploadProgressText = document.getElementById("uploadProgressText");
const uploadLoaded = document.getElementById("uploadLoaded");
const docName = document.getElementById("docName");
const docMeta = document.getElementById("docMeta");
const chunkBadge = document.getElementById("chunkBadge");
const ingestTabs = document.getElementById("ingestTabs");
const textTitle = document.getElementById("textTitle");
const textContent = document.getElementById("textContent");
const indexTextBtn = document.getElementById("indexTextBtn");
const textCharCount = document.getElementById("textCharCount");

const togglePdf = document.getElementById("togglePdf");
const toggleText = document.getElementById("toggleText");
const sourceKnob = document.getElementById("sourceKnob");

let mediaRecorder;
let audioChunks = [];
let docLoaded = false;
let busy = false; // true while recording, transcribing, thinking or speaking
let activeTab = "pdf";

// ── API helpers ───────────────────────────────────────────
// Each browser tab gets its own id so the server keeps a separate
// conversation history per visitor.
const SESSION_ID = (() => {
  const key = "voiceRagSessionId";
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");
    sessionStorage.setItem(key, id);
  }
  return id;
})();

// POST to the API and return parsed JSON, throwing an Error with the
// server's own message when the request fails.
async function api(path, options = {}) {
  const res = await fetch(path, {
    method: "POST",
    ...options,
    headers: { "X-Session-Id": SESSION_ID, ...(options.headers || {}) },
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // non-JSON body (proxy error page, timeout, ...)
  }
  if (!res.ok) {
    throw new Error(
      data?.error || data?.detail || `Request failed (${res.status})`,
    );
  }
  return data;
}

// Pick a recording format this browser supports. Safari only does mp4.
function pickAudioMimeType() {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
  return candidates.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || "";
}

function extensionFor(mimeType) {
  if (mimeType.includes("mp4")) return "m4a";
  if (mimeType.includes("ogg")) return "ogg";
  return "webm";
}

function stopSpeaking() {
  if (!audioPlayer.paused) {
    audioPlayer.pause();
    audioPlayer.currentTime = 0;
  }
}

// ── Pill toggle helpers ───────────────────────────────────
function positionKnob() {
  const active = activeTab === "pdf" ? togglePdf : toggleText;
  sourceKnob.style.width = active.offsetWidth + "px";
  sourceKnob.style.transform = `translateX(${active.offsetLeft - 3}px)`;
}
// Run once after layout so the knob starts in the right place
requestAnimationFrame(positionKnob);
window.addEventListener("resize", positionKnob);

// ── Upload zone ───────────────────────────────────────────

function setUploadState(state, info = {}) {
  uploadIdle.style.display = "none";
  uploadTextIdle.style.display = "none";
  uploadProgress.style.display = state === "progress" ? "flex" : "none";
  uploadLoaded.style.display = state === "loaded" ? "flex" : "none";
  ingestTabs.style.display = state === "loaded" ? "none" : "flex";

  if (state === "idle") {
    // show correct idle panel based on active tab
    if (activeTab === "pdf") {
      uploadIdle.style.display = "flex";
    } else {
      uploadTextIdle.style.display = "flex";
    }
  }

  uploadZone.classList.toggle("loaded", state === "loaded");

  if (state === "loaded") {
    docName.textContent = info.filename || info.title || "document";
    if (info.pages) {
      docMeta.textContent = `${info.pages} pages · ${info.chunks ?? "?"} chunks indexed`;
    } else {
      docMeta.textContent = `${info.characters ? info.characters.toLocaleString() + " chars · " : ""}${info.chunks ?? "?"} chunks indexed`;
    }
    docLoaded = true;
  } else {
    docLoaded = false;
  }

  // Enable mic only when a doc is loaded
  recordBtn.disabled = !docLoaded;
  chatInput.disabled = !docLoaded;
  sendBtn.disabled = !docLoaded;
  if (docLoaded) {
    chatInput.placeholder = "Type a message (or use the mic)...";
  } else {
    chatInput.placeholder = "Upload a PDF or paste text to chat...";
  }
}

async function handleFileUpload(file) {
  if (!file || !file.name.toLowerCase().endsWith(".pdf")) {
    showToast("Please choose a PDF file.");
    return;
  }

  setUploadState("progress");

  const estimatedChunks = Math.max(1, Math.ceil(file.size / 15000));
  chunkBadge.textContent = `~${estimatedChunks} chunks`;

  if (estimatedChunks < 30)
    uploadProgressText.textContent = "Processing… (~30s)";
  else if (estimatedChunks < 50)
    uploadProgressText.textContent = "Processing… (~60s)";
  else if (estimatedChunks < 100)
    uploadProgressText.textContent = "Processing… (~90s)";
  else if (estimatedChunks < 200)
    uploadProgressText.textContent = "Processing… (~2 min)";
  else uploadProgressText.textContent = "Processing… (~3 min)";

  const formData = new FormData();
  formData.append("file", file);

  try {
    const data = await api("/ingest", { body: formData });
    chunkBadge.textContent = `${data.chunks} chunks`;
    setUploadState("loaded", data);
    showToast("✓ Document indexed successfully!", "success");
  } catch (err) {
    setUploadState("idle");
    showToast("Error: " + err.message);
    console.error(err);
  }
}

// Click to pick file
uploadBtn.onclick = () => fileInput.click();
replaceBtn.onclick = () => {
  setUploadState("idle");
  if (activeTab === "pdf") fileInput.click();
};
fileInput.onchange = () => {
  if (fileInput.files[0]) handleFileUpload(fileInput.files[0]);
  fileInput.value = ""; // reset so same file can be re-uploaded
};

// ── Toggle switching ──────────────────────────────────────
function switchTab(tab) {
  activeTab = tab;
  togglePdf.classList.toggle("active", tab === "pdf");
  toggleText.classList.toggle("active", tab === "text");
  positionKnob();
  uploadIdle.style.display = tab === "pdf" ? "flex" : "none";
  uploadTextIdle.style.display = tab === "text" ? "flex" : "none";
}
togglePdf.onclick = () => switchTab("pdf");
toggleText.onclick = () => switchTab("text");

// ── Text char counter ──────────────────────────────────────
textContent.oninput = () => {
  const n = textContent.value.length;
  textCharCount.textContent =
    n.toLocaleString() + " character" + (n !== 1 ? "s" : "");
};

// ── Text ingestion ─────────────────────────────────────────
async function handleTextIngest() {
  const content = textContent.value.trim();
  const title = textTitle.value.trim() || "Pasted Text";

  if (!content) {
    showToast("Please paste some text first.");
    return;
  }
  if (content.length < 50) {
    showToast("Text is too short (minimum 50 characters).");
    return;
  }

  setUploadState("progress");
  const estimatedChunks = Math.max(1, Math.ceil(content.length / 350));
  chunkBadge.textContent = `~${estimatedChunks} chunks`;
  uploadProgressText.textContent =
    estimatedChunks < 50
      ? "Processing… (~30s)"
      : estimatedChunks < 100
        ? "Processing… (~60s)"
        : "Processing… (~90s)";

  try {
    const data = await api("/ingest/text", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: content, title }),
    });
    chunkBadge.textContent = `${data.chunks} chunks`;
    setUploadState("loaded", data);
    showToast("✓ Text indexed successfully!", "success");
  } catch (err) {
    setUploadState("idle");
    showToast("Error: " + err.message);
    console.error(err);
  }
}

indexTextBtn.onclick = handleTextIngest;

// Drag & drop
uploadZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  uploadZone.classList.add("drag-over");
});
uploadZone.addEventListener("dragleave", () =>
  uploadZone.classList.remove("drag-over"),
);
uploadZone.addEventListener("drop", (e) => {
  e.preventDefault();
  uploadZone.classList.remove("drag-over");
  const file = e.dataTransfer.files[0];
  if (file) handleFileUpload(file);
});

// ── State helpers ──────────────────────────────────────────
function setStatus(state, text) {
  statusDot.className = "status-dot " + state;
  statusText.textContent = text;

  if (state === "recording") {
    recordBtn.classList.add("recording");
    recordBtn.querySelector(".waveform").classList.add("active");
  } else {
    recordBtn.classList.remove("recording");
    recordBtn.querySelector(".waveform").classList.remove("active");
  }

  if (state !== "idle") {
    busy =
      state === "processing" || state === "speaking" || state === "recording";
    recordBtn.disabled =
      !docLoaded || state === "processing" || state === "speaking";
    chatInput.disabled = !docLoaded || busy;
    sendBtn.disabled = !docLoaded || busy || !chatInput.value.trim();
  }
}

function showToast(msg, type = "error") {
  let toast = document.querySelector(".toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.className = "toast";
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.style.background = type === "success" ? "#2e7d32" : "#c62828";
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 3500);
}

function getTime() {
  return new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ── Chat bubble builder ────────────────────────────────────
function addBubble(role, text) {
  if (emptyState) emptyState.style.display = "none";

  const wrap = document.createElement("div");
  wrap.className = "chat-bubble " + role;

  const avatar = document.createElement("div");
  avatar.className = "bubble-avatar";
  avatar.textContent = role === "user" ? "You" : "AI";

  const body = document.createElement("div");
  body.className = "bubble-body";

  const bubble = document.createElement("div");
  bubble.className = "bubble-text";
  bubble.textContent = text;

  const time = document.createElement("div");
  time.className = "bubble-time";
  time.textContent = getTime();

  body.appendChild(bubble);
  body.appendChild(time);
  wrap.appendChild(avatar);
  wrap.appendChild(body);
  conversationArea.appendChild(wrap);
  conversationArea.scrollTop = conversationArea.scrollHeight;
  return wrap;
}

function addThinkingBubble() {
  if (emptyState) emptyState.style.display = "none";

  const wrap = document.createElement("div");
  wrap.className = "chat-bubble ai thinking-bubble";

  const avatar = document.createElement("div");
  avatar.className = "bubble-avatar";
  avatar.textContent = "AI";

  const body = document.createElement("div");
  body.className = "bubble-body";

  const bubble = document.createElement("div");
  bubble.className = "bubble-text";
  bubble.innerHTML =
    '<div class="dots"><span></span><span></span><span></span></div>';

  body.appendChild(bubble);
  wrap.appendChild(avatar);
  wrap.appendChild(body);
  conversationArea.appendChild(wrap);
  conversationArea.scrollTop = conversationArea.scrollHeight;
  return wrap;
}

// ── Recording ─────────────────────────────────────────────
recordBtn.onclick = async () => {
  if (!docLoaded) {
    showToast("Upload a PDF or paste text first.");
    return;
  }
  if (!mediaRecorder || mediaRecorder.state === "inactive") {
    await startRecording();
  } else {
    stopRecording();
  }
};

async function startRecording() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        sampleRate: 16000,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    stopSpeaking();
    const mimeType = pickAudioMimeType();
    mediaRecorder = new MediaRecorder(stream, mimeType ? { mimeType } : {});
    audioChunks = [];

    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunks.push(e.data);
    };
    mediaRecorder.onstop = sendAudioToBackend;
    mediaRecorder.start();

    setStatus("recording", "Recording…");
  } catch (err) {
    showToast("Microphone access denied.");
    console.error(err);
  }
}

function stopRecording() {
  mediaRecorder.stop();
  mediaRecorder.stream.getTracks().forEach((t) => t.stop());
  setStatus("processing", "Transcribing…");
}

chatInput.addEventListener("input", () => {
  if (docLoaded && !busy) {
    sendBtn.disabled = !chatInput.value.trim();
  }
});

chatForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!docLoaded || busy) return;

  const msg = chatInput.value.trim();
  if (!msg) return;

  chatInput.value = "";
  sendBtn.disabled = true;
  stopSpeaking();

  addBubble("user", msg);
  const thinkingEl = addThinkingBubble();
  setStatus("processing", "Thinking…");

  try {
    const isTtsEnabled = ttsToggle.checked;
    const data = await api("/chat", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: msg, tts: isTtsEnabled }),
    });

    thinkingEl.remove();
    addBubble("ai", data.answer);

    if (isTtsEnabled && data.audio_base64) {
      setStatus("speaking", "Speaking…");
      const bytes = Uint8Array.from(atob(data.audio_base64), (c) =>
        c.charCodeAt(0),
      );
      const audioURL = URL.createObjectURL(
        new Blob([bytes], { type: "audio/mpeg" }),
      );
      const finish = () => {
        setStatus("ready", "Ready");
        URL.revokeObjectURL(audioURL);
      };
      audioPlayer.src = audioURL;
      audioPlayer.onended = finish;
      try {
        await audioPlayer.play();
      } catch (playErr) {
        // Autoplay blocked: the text answer is already on screen.
        console.warn(playErr);
        finish();
      }
    } else {
      setStatus("ready", "Ready");
    }
  } catch (err) {
    thinkingEl.remove();
    showToast("Error: " + err.message);
    setStatus("ready", "Ready");
  }
});

// ── Send to backend ────────────────────────────────────────
async function sendAudioToBackend() {
  const mimeType = mediaRecorder.mimeType || "audio/webm";
  const blob = new Blob(audioChunks, { type: mimeType });
  const formData = new FormData();
  formData.append("audio", blob, `question.${extensionFor(mimeType)}`);

  setStatus("processing", "Transcribing…");

  try {
    const data = await api("/voice/text", { body: formData });

    // Pipe the transcribed text into the chat flow manually for visual feedback
    chatInput.value = data.question;
    sendBtn.disabled = false;

    // Auto-submit the transcribed text
    busy = false;
    chatForm.requestSubmit();
  } catch (err) {
    showToast("Error: " + err.message);
    setStatus("ready", "Ready");
    console.error(err);
  }
}

// ── Init ──────────────────────────────────────────────────
// Always ask the user to choose a data source — never reuse a previous session's index.
(() => {
  setUploadState("idle");
  setStatus("idle", "Choose a data source to begin");
})();
