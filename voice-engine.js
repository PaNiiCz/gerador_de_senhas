/**
 * voice-engine.js — transcrição, cadastro, teste e desbloqueio por voz
 * Reconhecimento de fala 100% offline, rodando no processo principal.
 * Usa sherpa-onnx: detecção de voz (Silero VAD), Parakeet TDT v3 (fala) e
 * CAM++ 3D-Speaker zh+en (impressão digital da voz).
 * Nada é enviado para a internet e nenhum áudio é salvo.
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const { app, safeStorage } = require('electron');

const SAMPLE_RATE = 16000;
const WINDOW = 512;                              // tamanho do bloco que o VAD aceita
const PREROLL_BLOCKS = 10;                       // ~0,3 s antes da fala (para não cortar o começo)
const PARTIAL_EVERY_MS = 900;                    // de quanto em quanto tempo mostra o texto parcial
const MIN_PARTIAL_SAMPLES = SAMPLE_RATE * 0.6;   // só faz parcial depois de 0,6 s de fala

// ---- AJUSTES DE SENSIBILIDADE (mexa aqui se precisar) ----
const INPUT_GAIN = 3;           // ganho digital no áudio que chega (1 = sem ganho)
const VAD_THRESHOLD = 0.35;     // 0 a 1: menor = mais sensível
const VAD_MIN_SPEECH = 0.15;    // fala mínima em segundos
const NORMALIZE_PEAK = 0.7;     // pico alvo ao normalizar cada frase antes de transcrever
const NORMALIZE_MAX_GAIN = 6;   // ganho máximo da normalização

// Tempo de silêncio que o VAD espera antes de dar a frase por terminada
const VAD_MIN_SILENCE = 0.5;            // modo transcrição normal
const VAD_MIN_SILENCE_VOICEPRINT = 1.3; // cadastro, teste e desbloqueio (aguenta pausas entre as palavras)

// ---- AJUSTES DA VOZ ----
const SPEAKER_THRESHOLD = 0.50;     // PROVISÓRIO para o modelo novo: precisa ser calibrado com o teste
const MIN_SPEAKER_SECONDS = 1.2;    // frases mais curtas que isso não servem para a voz
const MIN_ENROLL_SAMPLES = 6;       // mínimo de amostras para salvar o cadastro
const MIN_WORDS_MATCH = 4;          // quantas palavras da frase pedida precisam bater (de 5)
const MAX_FAILS = 3;                // tentativas erradas até bloquear a voz
const GRANT_MS = 15000;             // tempo que a chave fica liberada depois da voz aprovada

// Os modelos ficam FORA do projeto (e fora do OneDrive)
const MODELS_DIR = path.join(os.homedir(), 'luminous-modelos');
const ASR_DIR = path.join(MODELS_DIR, 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8');
const FILES = {
    encoder: path.join(ASR_DIR, 'encoder.int8.onnx'),
    decoder: path.join(ASR_DIR, 'decoder.int8.onnx'),
    joiner: path.join(ASR_DIR, 'joiner.int8.onnx'),
    tokens: path.join(ASR_DIR, 'tokens.txt'),
    vad: path.join(MODELS_DIR, 'silero_vad.onnx')
};
const SPEAKER_MODEL = path.join(MODELS_DIR, '3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx');
// Identifica qual modelo gerou a voz cadastrada. Se trocar o modelo, mude este nome:
// a voz antiga deixa de valer e precisa ser cadastrada de novo.
const SPEAKER_MODEL_ID = 'campplus-zh-en-v1';

let sherpa = null;
let recognizer = null;
let vad = null;
let vadSilence = VAD_MIN_SILENCE;   // tempo de silêncio com que o VAD atual foi criado
let extractor = null;         // extrator da impressão digital da voz
let speakerError = '';
let loading = null;

// estado da sessão de escuta
let running = false;
let mode = 'transcribe';      // 'transcribe' | 'enroll' | 'verify' | 'unlock'
let send = () => {};
let generation = 0;           // muda a cada sessão, para descartar resultados antigos
let utterId = 0;              // número da frase atual
let pending = new Float32Array(0);
let preRoll = [];
let current = [];
let currentLen = 0;
let speaking = false;
let lastDetected = false;     // último estado do VAD (para avisar a tela quando mudar)
let lastPartialAt = 0;
let lastPartialText = '';
let busy = false;
let queue = Promise.resolve();

// frase que a tela está pedindo agora (lista de palavras normalizadas)
let expected = null;

// cadastro da voz
let enrollTmp = [];           // amostras do cadastro em andamento (só na memória)
let voiceprint = null;        // impressão digital salva (lista de vetores)
let voiceprintLoaded = false;

// desbloqueio por voz
let unlockGrantUntil = 0;     // até quando a chave pode ser entregue (0 = não pode)
let failState = null;         // { fails, locked } (salvo em arquivo)

function errMsg(err) {
    return String((err && err.message) || err);
}

// número com vírgula, para os logs (ex.: 1,25)
function num(n, digits = 1) {
    return Number(n).toFixed(digits).replace('.', ',');
}

function concat(chunks, total) {
    const out = new Float32Array(total);
    let off = 0;
    for (const c of chunks) {
        out.set(c, off);
        off += c.length;
    }
    return out;
}

// ============================================
// CONFERIR AS PALAVRAS (frase pedida x frase ouvida)
// ============================================
// minúsculas, sem acentos, sem pontuação
function normWords(text) {
    return String(text || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
}

// duas palavras "iguais": idênticas, ou uma é a outra com um pequeno final a mais (plural)
function similar(a, b) {
    if (a === b) return true;
    if (a.length >= 4 && b.length >= 4 && Math.abs(a.length - b.length) <= 2) {
        return a.startsWith(b) || b.startsWith(a);
    }
    return false;
}

// quantas palavras pedidas aparecem na fala (cada palavra ouvida só vale uma vez)
function countMatches(expectedWords, heardText) {
    const heard = normWords(heardText);
    const used = new Array(heard.length).fill(false);
    let matched = 0;
    for (const w of expectedWords) {
        for (let i = 0; i < heard.length; i++) {
            if (!used[i] && similar(w, heard[i])) {
                used[i] = true;
                matched++;
                break;
            }
        }
    }
    return matched;
}

// a tela chama isto toda vez que mostra uma frase nova
function setExpected(phrase) {
    const words = normWords(phrase);
    expected = words.length ? words : null;
}

// ============================================
// MATEMÁTICA DA VOZ
// ============================================
function unit(v) {
    let n = 0;
    for (let i = 0; i < v.length; i++) n += v[i] * v[i];
    n = Math.sqrt(n) || 1;
    const out = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
    return out;
}

function dot(a, b) {
    let s = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) s += a[i] * b[i];
    return s;
}

// média das N maiores semelhanças
function meanTop(values, n) {
    const top = values.slice().sort((a, b) => b - a).slice(0, n);
    return top.reduce((s, x) => s + x, 0) / (top.length || 1);
}

// O Electron não aceita "buffer externo" do módulo nativo.
// O segundo argumento "false" manda o módulo devolver uma cópia normal.
function embed(samples) {
    const stream = extractor.createStream();
    stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
    return Float32Array.from(extractor.compute(stream, false));
}

// ============================================
// ARQUIVOS (criptografados pelo Windows)
// ============================================
const voiceFile = () => path.join(app.getPath('userData'), 'voz.bin');
const keyFile = () => path.join(app.getPath('userData'), 'chave.bin');
const failsFile = () => path.join(app.getPath('userData'), 'voz-tentativas.bin');

function loadVoiceprint() {
    if (voiceprintLoaded) return;
    voiceprintLoaded = true;
    try {
        const file = voiceFile();
        if (!fs.existsSync(file)) return;
        const json = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
        if (json && json.model !== SPEAKER_MODEL_ID) {
            // voz cadastrada com outro modelo: não dá para comparar, precisa cadastrar de novo
            console.log('[voz] cadastro antigo (outro modelo de voz): cadastre a voz de novo');
            return;
        }
        if (json && json.v === 1 && Array.isArray(json.embeddings) && json.embeddings.length) {
            voiceprint = json.embeddings.map(e => Float32Array.from(e));
        }
    } catch (e) {
        voiceprint = null;
        console.warn('[voz] não consegui ler o cadastro de voz:', errMsg(e));
    }
}

// contador de tentativas erradas (salvo em arquivo: fechar e abrir o app não zera)
function loadFails() {
    if (failState) return failState;
    failState = { fails: 0, locked: false };
    try {
        const file = failsFile();
        if (fs.existsSync(file)) {
            const j = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
            failState = { fails: Number(j.fails) || 0, locked: !!j.locked };
        }
    } catch (e) {
        // arquivo ilegível ou mexido = por segurança, a voz fica bloqueada
        failState = { fails: MAX_FAILS, locked: true };
    }
    return failState;
}

function saveFails() {
    try {
        if (!safeStorage.isEncryptionAvailable()) return;
        const file = failsFile();
        fs.writeFileSync(file + '.tmp', safeStorage.encryptString(JSON.stringify(failState)));
        fs.renameSync(file + '.tmp', file);
    } catch (e) {
        console.warn('[voz] não consegui salvar o contador de tentativas:', errMsg(e));
    }
}

// entrou com a senha mestra: a voz volta a funcionar
function resetFails() {
    failState = { fails: 0, locked: false };
    try {
        const file = failsFile();
        if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch (e) {}
}

function registerFail() {
    const st = loadFails();
    st.fails += 1;
    if (st.fails >= MAX_FAILS) st.locked = true;
    saveFails();
    return { locked: st.locked, attemptsLeft: Math.max(0, MAX_FAILS - st.fails) };
}

function status() {
    loadVoiceprint();
    const st = loadFails();
    const voiceUnlock = !!voiceprint && fs.existsSync(keyFile()) && safeStorage.isEncryptionAvailable();
    return {
        enrolled: !!voiceprint,
        samples: voiceprint ? voiceprint.length : 0,
        threshold: SPEAKER_THRESHOLD,
        encryption: safeStorage.isEncryptionAvailable(),
        voiceUnlock,
        locked: st.locked,
        attemptsLeft: Math.max(0, MAX_FAILS - st.fails)
    };
}

// salva a impressão digital da voz E a chave do cofre (a tela só chama depois de conferir a senha mestra)
function enrollCommit(keyB64) {
    if (enrollTmp.length < MIN_ENROLL_SAMPLES) {
        return { ok: false, code: 'FEW', count: enrollTmp.length };
    }
    if (!safeStorage.isEncryptionAvailable()) {
        return { ok: false, code: 'NO_ENCRYPTION' };
    }

    let keyBuf = null;
    try { keyBuf = Buffer.from(String(keyB64 || ''), 'base64'); } catch (e) { keyBuf = null; }
    if (!keyBuf || keyBuf.length !== 32) {
        return { ok: false, code: 'NO_KEY' };
    }

    const list = enrollTmp.slice();
    // consistência: cada amostra comparada com as outras (otimista, pois é da mesma sessão)
    const loo = list.map((e, i) =>
        meanTop(list.filter((_, j) => j !== i).map(o => dot(e, o)), 3));

    try {
        const vp = safeStorage.encryptString(JSON.stringify({
            v: 1,
            model: SPEAKER_MODEL_ID,
            embeddings: list.map(e => Array.from(e))
        }));
        const kb = safeStorage.encryptString(keyBuf.toString('base64'));
        fs.writeFileSync(voiceFile() + '.tmp', vp);
        fs.writeFileSync(keyFile() + '.tmp', kb);
        fs.renameSync(keyFile() + '.tmp', keyFile());
        fs.renameSync(voiceFile() + '.tmp', voiceFile());
    } catch (e) {
        keyBuf.fill(0);
        return { ok: false, code: 'SAVE_FAILED', message: errMsg(e) };
    }
    keyBuf.fill(0);

    voiceprint = list;
    voiceprintLoaded = true;
    enrollTmp = [];
    resetFails();
    return {
        ok: true,
        count: list.length,
        min: Math.min(...loo),
        avg: loo.reduce((s, x) => s + x, 0) / loo.length
    };
}

// entrega a chave do cofre, mas SÓ se a voz acabou de ser aprovada (vale uma única vez)
function takeKey() {
    if (Date.now() > unlockGrantUntil) return null;
    unlockGrantUntil = 0;
    try {
        return safeStorage.decryptString(fs.readFileSync(keyFile()));
    } catch (e) {
        return null;
    }
}

function deleteVoiceprint() {
    try {
        for (const f of [voiceFile(), keyFile()]) {
            if (fs.existsSync(f)) fs.unlinkSync(f);
        }
    } catch (e) {
        return { ok: false, message: errMsg(e) };
    }
    voiceprint = null;
    voiceprintLoaded = true;
    enrollTmp = [];
    unlockGrantUntil = 0;
    resetFails();
    return { ok: true };
}

// ============================================
// VAD (detector de fala) — criado com o tempo de silêncio pedido
// ============================================
function createVad(minSilence) {
    return new sherpa.Vad({
        sileroVad: {
            model: FILES.vad,
            threshold: VAD_THRESHOLD,
            minSpeechDuration: VAD_MIN_SPEECH,
            minSilenceDuration: minSilence,
            maxSpeechDuration: 15,
            windowSize: WINDOW
        },
        sampleRate: SAMPLE_RATE,
        numThreads: 1,
        debug: false
    }, 30);
}

// ============================================
// CARREGAR (só na primeira vez; leva alguns segundos)
// ============================================
function initResult() {
    return { ok: true, speaker: !!extractor, speakerError };
}

async function init() {
    if (recognizer && vad) return initResult();
    if (loading) return loading;

    loading = (async () => {
        const missing = Object.values(FILES)
            .filter(f => !fs.existsSync(f))
            .map(f => path.basename(f));
        if (missing.length) {
            return { ok: false, code: 'MODEL_MISSING', dir: MODELS_DIR, missing };
        }

        try {
            sherpa = require('sherpa-onnx-node');
        } catch (e) {
            return { ok: false, code: 'ADDON_MISSING', message: errMsg(e) };
        }

        try {
            const threads = Math.max(2, Math.min(4, Math.floor(os.cpus().length / 2)));

            recognizer = await sherpa.OfflineRecognizer.createAsync({
                featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
                modelConfig: {
                    transducer: {
                        encoder: FILES.encoder,
                        decoder: FILES.decoder,
                        joiner: FILES.joiner
                    },
                    tokens: FILES.tokens,
                    numThreads: threads,
                    provider: 'cpu',
                    debug: false,
                    modelType: 'nemo_transducer'
                }
            });

            vad = createVad(VAD_MIN_SILENCE);
            vadSilence = VAD_MIN_SILENCE;
        } catch (e) {
            recognizer = null;
            vad = null;
            return { ok: false, code: 'LOAD_FAILED', message: errMsg(e) };
        }

        // modelo da voz (opcional: sem ele a transcrição continua funcionando)
        extractor = null;
        speakerError = '';
        if (fs.existsSync(SPEAKER_MODEL)) {
            try {
                extractor = new sherpa.SpeakerEmbeddingExtractor({
                    model: SPEAKER_MODEL,
                    numThreads: 1,
                    debug: false,
                    provider: 'cpu'
                });
            } catch (e) {
                speakerError = errMsg(e);
            }
        } else {
            speakerError = 'MISSING';
        }

        return initResult();
    })();

    try {
        return await loading;
    } finally {
        loading = null;
    }
}

// ============================================
// DECODIFICAR (transforma áudio em texto)
// ============================================
async function runDecode(samples) {
    const t0 = Date.now();

    // normaliza: se a frase ficou baixa, sobe o volume dela antes de transcrever
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
        const a = Math.abs(samples[i]);
        if (a > peak) peak = a;
    }
    let input = samples;
    if (peak > 0.001 && peak < NORMALIZE_PEAK) {
        const k = Math.min(NORMALIZE_PEAK / peak, NORMALIZE_MAX_GAIN);
        input = new Float32Array(samples.length);
        for (let i = 0; i < samples.length; i++) input[i] = samples[i] * k;
    }

    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples: input, sampleRate: SAMPLE_RATE });
    const result = (await recognizer.decodeAsync(stream)) || recognizer.getResult(stream);
    const text = (result && result.text ? String(result.text) : '').trim();
    return { text, ms: Date.now() - t0, seconds: samples.length / SAMPLE_RATE, peak, input };
}

// ============================================
// DESBLOQUEIO POR VOZ
// ============================================
function analyzeUnlock(r) {
    const st = loadFails();
    if (st.locked) return { status: 'locked' };

    // estes casos NÃO contam como tentativa errada
    if (!r.text) return { status: 'nospeech' };
    if (!expected) return { status: 'nophrase' };
    if (r.seconds < MIN_SPEAKER_SECONDS) return { status: 'short' };

    loadVoiceprint();
    if (!voiceprint || !fs.existsSync(keyFile())) return { status: 'noprint' };

    // a partir daqui conta como tentativa: cada frase vale uma única vez
    const phrase = expected;
    expected = null;

    // 1) as palavras ditas precisam ser as da frase pedida
    const matched = countMatches(phrase, r.text);
    const need = Math.min(MIN_WORDS_MATCH, phrase.length);
    if (matched < need) {
        return Object.assign(
            { status: 'wrongwords', matched, total: phrase.length, need, asked: phrase.join(' ') },
            registerFail()
        );
    }

    // 2) a voz precisa ser a cadastrada
    let score;
    try {
        const emb = unit(embed(r.input));
        score = meanTop(voiceprint.map(v => dot(v, emb)), 3);
    } catch (e) {
        return { status: 'error', message: errMsg(e) };
    }

    if (score >= SPEAKER_THRESHOLD) {
        st.fails = 0;
        saveFails();
        unlockGrantUntil = Date.now() + GRANT_MS;
        return { status: 'unlocked', score };
    }
    return Object.assign({ status: 'rejected', score }, registerFail());
}

// ============================================
// ANALISAR A VOZ (cadastro, teste e desbloqueio)
// ============================================
function analyzeSpeaker(modeNow, r) {
    if (!extractor) return { status: 'error', message: 'modelo de voz (locutor) não carregado' };
    if (modeNow === 'unlock') return analyzeUnlock(r);
    if (!r.text) return { status: 'nospeech' };

    // 1) as palavras ditas precisam ser as da frase pedida
    if (expected) {
        const matched = countMatches(expected, r.text);
        const need = Math.min(MIN_WORDS_MATCH, expected.length);
        if (matched < need) {
            return { status: 'wrongwords', matched, total: expected.length, need };
        }
    }

    // 2) a frase precisa ter duração mínima
    if (r.seconds < MIN_SPEAKER_SECONDS) return { status: 'short' };

    try {
        const emb = unit(embed(r.input));

        if (modeNow === 'enroll') {
            enrollTmp.push(emb);
            return { status: 'enrolled', count: enrollTmp.length };
        }

        loadVoiceprint();
        if (!voiceprint) return { status: 'noprint' };

        const score = meanTop(voiceprint.map(v => dot(v, emb)), 3);
        return { status: 'scored', score, match: score >= SPEAKER_THRESHOLD, threshold: SPEAKER_THRESHOLD };
    } catch (e) {
        return { status: 'error', message: errMsg(e) };
    }
}

// escreve no terminal o que aconteceu com a frase (para diagnóstico)
function logSpeaker(r, speaker) {
    if (!speaker) return;
    const s = speaker.status;
    if (s === 'enrolled') {
        console.log('[voz] amostra ' + speaker.count + ' aceita (' + num(r.seconds) + ' s) texto: ' + r.text);
    } else if (s === 'wrongwords') {
        const asked = speaker.asked || (expected ? expected.join(' ') : '');
        console.log('[voz] recusada: palavras diferentes (acertou ' + speaker.matched + ' de ' + speaker.total +
            ', precisa de ' + speaker.need + ') pedido: ' + asked + ' · ouvido: ' + r.text +
            (speaker.attemptsLeft !== undefined ? ' · tentativas restantes: ' + speaker.attemptsLeft : ''));
        if (speaker.locked) console.log('[voz] VOZ BLOQUEADA: só a senha mestra reabre');
    } else if (s === 'short') {
        console.log('[voz] recusada: curta demais (' + num(r.seconds) + ' s, mínimo ' + num(MIN_SPEAKER_SECONDS) + ' s) texto: ' + r.text);
    } else if (s === 'nospeech') {
        console.log('[voz] recusada: nenhuma palavra entendida (' + num(r.seconds) + ' s)');
    } else if (s === 'scored') {
        console.log('[voz] pontuação ' + num(speaker.score, 2) + ' (' + num(r.seconds) + ' s) texto: ' + r.text);
    } else if (s === 'unlocked') {
        console.log('[voz] desbloqueio ACEITO · pontuação ' + num(speaker.score, 2) + ' (limite ' + num(SPEAKER_THRESHOLD, 2) + ')');
    } else if (s === 'rejected') {
        console.log('[voz] desbloqueio RECUSADO · pontuação ' + num(speaker.score, 2) + ' (limite ' + num(SPEAKER_THRESHOLD, 2) +
            ') · tentativas restantes: ' + speaker.attemptsLeft);
        if (speaker.locked) console.log('[voz] VOZ BLOQUEADA: só a senha mestra reabre');
    } else if (s === 'locked') {
        console.log('[voz] voz bloqueada: só a senha mestra reabre');
    } else if (s === 'nophrase') {
        console.log('[voz] frase ignorada: a tela ainda não mandou a frase pedida');
    } else if (s === 'noprint') {
        console.log('[voz] sem voz cadastrada para comparar');
    } else if (s === 'error') {
        console.log('[voz] erro na análise da voz: ' + speaker.message);
    }
}

function enqueueFinal(samples) {
    const gen = generation;
    const modeNow = mode;
    queue = queue
        .then(async () => {
            const r = await runDecode(samples);
            const speaker = modeNow === 'transcribe' ? null : analyzeSpeaker(modeNow, r);
            return { r, speaker };
        })
        .then(({ r, speaker }) => {
            if (!r.text) {
                console.log('[voz] frase de ' + r.seconds.toFixed(1) + ' s voltou SEM texto (pico ' + r.peak.toFixed(2) + ')');
            }
            logSpeaker(r, speaker);

            // no desbloqueio a pontuação NÃO vai para a tela (só para o terminal)
            let publicSpeaker = speaker;
            if (speaker && modeNow === 'unlock') {
                publicSpeaker = Object.assign({}, speaker);
                delete publicSpeaker.score;
            }

            if (gen === generation) {
                send({ type: 'final', text: r.text, ms: r.ms, seconds: r.seconds, speaker: publicSpeaker });
            }
        })
        .catch(err => send({ type: 'error', message: errMsg(err) }));
}

function maybePartial() {
    const now = Date.now();
    if (busy || now - lastPartialAt < PARTIAL_EVERY_MS || currentLen < MIN_PARTIAL_SAMPLES) return;

    lastPartialAt = now;
    busy = true;
    const samples = concat(current, currentLen);
    const gen = generation;
    const id = utterId;

    queue = queue
        .then(() => runDecode(samples))
        .then(r => {
            if (gen === generation && id === utterId && speaking && r.text && r.text !== lastPartialText) {
                lastPartialText = r.text;
                send({ type: 'partial', text: r.text });
            }
        })
        .catch(err => send({ type: 'error', message: errMsg(err) }))
        .then(() => { busy = false; });
}

// ============================================
// RECEBER ÁUDIO
// ============================================
function drainSegments() {
    let any = false;
    while (!vad.isEmpty()) {
        const seg = vad.front(false);
        const samples = new Float32Array(seg.samples);   // cópia segura
        vad.pop();
        enqueueFinal(samples);
        any = true;
    }
    return any;
}

function processBlock(chunk) {
    vad.acceptWaveform(chunk);
    const detected = vad.isDetected();

    // avisa a tela quando o VAD "acorda" ou "dorme"
    if (detected !== lastDetected) {
        lastDetected = detected;
        send({ type: 'vad', on: detected });
        if (detected) console.log('[voz] VAD detectou fala');
    }

    if (detected && !speaking) {
        speaking = true;
        utterId++;
        current = preRoll.slice();
        currentLen = current.length * WINDOW;
        lastPartialAt = Date.now();
        lastPartialText = '';
    }

    if (speaking) {
        current.push(chunk);
        currentLen += chunk.length;
    } else {
        preRoll.push(chunk);
        if (preRoll.length > PREROLL_BLOCKS) preRoll.shift();
    }

    // frase completa (fala seguida de silêncio suficiente)
    if (drainSegments()) {
        speaking = false;
        current = [];
        currentLen = 0;
        preRoll = [];
        return;
    }

    if (speaking && detected) maybePartial();
}

function feed(samples) {
    if (!running || !recognizer || !vad) return;

    // ganho digital (com limite para não estourar)
    const boosted = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
        let v = samples[i] * INPUT_GAIN;
        if (v > 1) v = 1;
        else if (v < -1) v = -1;
        boosted[i] = v;
    }

    let buf = boosted;
    if (pending.length) {
        buf = new Float32Array(pending.length + boosted.length);
        buf.set(pending, 0);
        buf.set(boosted, pending.length);
    }

    let offset = 0;
    while (buf.length - offset >= WINDOW) {
        processBlock(buf.slice(offset, offset + WINDOW));
        offset += WINDOW;
    }
    pending = buf.slice(offset);
}

// ============================================
// INICIAR / PARAR
// ============================================
function resetState() {
    generation++;
    pending = new Float32Array(0);
    preRoll = [];
    current = [];
    currentLen = 0;
    speaking = false;
    lastDetected = false;
    lastPartialText = '';
    if (vad) vad.reset();
}

function start(sendFn, requestedMode) {
    send = typeof sendFn === 'function' ? sendFn : () => {};
    mode = (requestedMode === 'enroll' || requestedMode === 'verify' || requestedMode === 'unlock')
        ? requestedMode : 'transcribe';
    if (mode === 'enroll') enrollTmp = [];

    console.log('[voz] motor · modelo de voz ' + SPEAKER_MODEL_ID + ' · modo ' + mode);

    // cadastro, teste e desbloqueio toleram pausas maiores entre as palavras
    const wanted = mode === 'transcribe' ? VAD_MIN_SILENCE : VAD_MIN_SILENCE_VOICEPRINT;
    if (vad && wanted !== vadSilence) {
        try {
            vad = createVad(wanted);
            vadSilence = wanted;
            console.log('[voz] VAD recriado: silêncio de ' + num(wanted) + ' s (modo ' + mode + ')');
        } catch (e) {
            console.warn('[voz] não consegui recriar o VAD, mantendo o atual:', errMsg(e));
        }
    }

    resetState();
    running = true;
}

async function stop() {
    if (!running) return;
    running = false;
    try {
        if (vad) {
            vad.flush();            // fecha a frase que ficou pela metade
            drainSegments();
        }
    } catch (e) {
        send({ type: 'error', message: errMsg(e) });
    }
    await queue;                    // espera os resultados pendentes chegarem
    expected = null;                // sem sessão, sem frase pedida
    resetState();
}

module.exports = {
    init, start, feed, stop, status, enrollCommit, deleteVoiceprint,
    setExpected, takeKey, resetFails, MODELS_DIR
};