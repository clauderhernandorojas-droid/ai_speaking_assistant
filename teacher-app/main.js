const path = require('path');
const fs = require('fs');
const http = require('http');
const { WebSocketServer } = require('ws');
const { app, BrowserWindow, ipcMain, dialog } = require('electron');

// Cargar variables de entorno tanto en desarrollo como en la app empaquetada (NSIS / asar)
function loadEnvironmentVariables() {
  let envPath = null;

  // 1. En producción (cuando la app esté empaquetada), buscar en process.resourcesPath/.env
  if (app && app.isPackaged && process.resourcesPath) {
    const prodEnv = path.join(process.resourcesPath, '.env');
    if (fs.existsSync(prodEnv)) {
      envPath = prodEnv;
    }
  }

  // 2. En desarrollo, buscar el .env de teacher-app/.env o en el directorio de trabajo
  if (!envPath) {
    const devCandidates = [
      path.join(__dirname, '.env'),
      path.join(process.cwd(), '.env'),
      path.join(process.cwd(), 'teacher-app', '.env')
    ];
    for (const cand of devCandidates) {
      if (fs.existsSync(cand)) {
        envPath = cand;
        break;
      }
    }
  }

  if (envPath) {
    require('dotenv').config({ path: envPath, override: true });
    console.log(`[MAIN] Variables de entorno cargadas desde: ${envPath} (app.isPackaged: ${app?.isPackaged || false})`);
  } else {
    console.warn('[MAIN] No se encontró archivo .env ni en resourcesPath ni en directorio de desarrollo.');
  }

  // Personalización opcional del usuario en app.getPath('userData')/.env si existe
  try {
    if (app && app.isPackaged && typeof app.getPath === 'function') {
      const userDataEnv = path.join(app.getPath('userData'), '.env');
      if (fs.existsSync(userDataEnv)) {
        require('dotenv').config({ path: userDataEnv, override: true });
        console.log('[MAIN] Variables de entorno personalizadas cargadas desde userData:', userDataEnv);
      }
    }
  } catch (_) {}
}

loadEnvironmentVariables();
console.log('[MAIN] Supabase URL configurada:', !!process.env.SUPABASE_URL);
console.log('[MAIN] Gemini API Key configurada:', !!process.env.GEMINI_API_KEY);
const dbService = require('./src/db/index');
const speechCleaner = require('./src/ai/speech-cleaner');
const ieltsEngine = require('./src/ai/ielts-engine');
const geminiService = require('./src/ai/gemini-service');
const sessionService = require('./src/supabase/session-service');

let mainWindow = null;

function createWindow() {
  const iconPath = process.platform === 'win32'
    ? path.join(__dirname, 'assets', 'icon.ico')
    : path.join(__dirname, 'assets', 'icon.png');

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    title: 'IA Speaking Assistant - Teacher Dashboard',
    backgroundColor: '#0d1117',
    icon: fs.existsSync(iconPath) ? iconPath : path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false
    }
  });

  // Inicializar base de datos SQLite local en el directorio de usuario
  const storageDir = app.getPath('userData');
  dbService.initDatabase(storageDir);

  mainWindow.loadFile(path.join(__dirname, 'src', 'ui', 'index.html'));

  // Conectar eventos de Supabase Realtime hacia la interfaz del docente
  sessionService.setListeners({
    onStudentJoined: (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('session:studentJoined', data);
      }
    },
    onStudentMicStatus: (data) => {
      console.log('[MAIN session:studentMicStatus]', data);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('session:studentMicStatus', data);
      }
    },
    onAudioChunk: (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('session:audioChunk', data);
      }
    },
    onTranscriptSegment: (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('session:transcriptSegment', data);
      }
    },
    onMuteChange: (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('session:muteChanged', data);
      }
    },
    onStudentLeft: (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('session:studentLeft', data);
      }
    },
    onMicroExerciseAnswer: (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('session:microExerciseAnswer', data);
      }
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ==============================================================================
// CANALES IPC SEGUROS: COMUNICACIÓN RENDERER <-> MAIN (SQLITE & SISTEMA)
// ==============================================================================

ipcMain.handle('db:getStudents', async () => {
  return dbService.getStudents();
});

ipcMain.handle('db:createStudent', async (event, studentData) => {
  try {
    const { name, defaultLevel, notes } = studentData || {};
    return await dbService.createStudent(name, defaultLevel, notes);
  } catch (err) {
    console.error('[MAIN db:createStudent ERROR]', err);
    throw err;
  }
});

ipcMain.handle('db:updateStudent', async (event, studentId, studentData) => {
  try {
    return await dbService.updateStudent(studentId, studentData);
  } catch (err) {
    console.error('[MAIN db:updateStudent ERROR]', err);
    throw err;
  }
});

ipcMain.handle('db:deleteStudent', async (event, studentId) => {
  try {
    const id = Number(studentId);
    return await dbService.deleteStudent(id);
  } catch (err) {
    console.error('[MAIN db:deleteStudent ERROR]', err);
    throw err;
  }
});

ipcMain.handle('db:createSession', async (event, sessionData) => {
  const { studentId, sessionCode, durationMinutes } = sessionData;
  return dbService.createSession(studentId, sessionCode, durationMinutes);
});

ipcMain.handle('db:updateSession', async (event, sessionId, updates) => {
  return dbService.updateSession(sessionId, updates);
});

ipcMain.handle('db:addFeedbackItem', async (event, feedbackData) => {
  return dbService.addFeedbackItem(feedbackData);
});

ipcMain.handle('db:getFeedbackBySession', async (event, sessionId) => {
  return dbService.getFeedbackBySession(sessionId);
});

// ==============================================================================
// CANALES IPC DE IA: LIMPIEZA DE VOZ Y RÚBRICA IELTS
// ==============================================================================

ipcMain.handle('ai:cleanSpeech', async (event, rawText) => {
  return speechCleaner.cleanText(rawText);
});

ipcMain.handle('ai:evaluateUtterance', async (event, options) => {
  return ieltsEngine.evaluateUtterance(options);
});

ipcMain.handle('ai:cancelEvaluation', async (_event, analysisId) => {
  return ieltsEngine.cancelEvaluation(analysisId || null);
});

ipcMain.handle('ai:transcribeAudio', async (event, { base64Data, mimeType, previousContext }) => {
  try {
    if (!base64Data) return { transcript: '', pronunciationIssues: [] };
    const audioBuffer = Buffer.from(base64Data, 'base64');
    const result = await geminiService.transcribeAudio(audioBuffer, mimeType || 'audio/webm', previousContext || '');
    if (typeof result === 'string') {
      return { transcript: result, pronunciationIssues: [] };
    }
    return {
      transcript: result?.transcript || '',
      pronunciationIssues: Array.isArray(result?.pronunciationIssues) ? result.pronunciationIssues : []
    };
  } catch (err) {
    console.error('[MAIN ai:transcribeAudio ERROR]', err);
    return { transcript: '', pronunciationIssues: [] };
  }
});

ipcMain.handle('ai:generateMicroExercise', async (_event, params) => {
  try {
    console.log('[MAIN ai:generateMicroExercise] Solicitando ejercicio con params:', params);
    return await geminiService.generateMicroExercise(params || {});
  } catch (err) {
    console.error('[MAIN ai:generateMicroExercise ERROR]', err);
    throw new Error(err && err.message ? err.message : String(err));
  }
});

// ==============================================================================
// CANALES IPC DE SESIÓN EN TIEMPO REAL (SUPABASE BRIDGE)
// ==============================================================================

ipcMain.handle('session:initRoom', async (event, sessionData) => {
  try {
    return await sessionService.initRoom(sessionData);
  } catch (err) {
    console.error('[MAIN session:initRoom ERROR]', err);
    const msg = err && err.message ? err.message : (typeof err === 'object' ? JSON.stringify(err) : String(err));
    throw new Error(msg);
  }
});

ipcMain.handle('session:start', async (event, sessionData) => {
  try {
    return await sessionService.startSession(sessionData);
  } catch (err) {
    console.error('[MAIN session:start ERROR]', err);
    const msg = err && err.message ? err.message : (typeof err === 'object' ? JSON.stringify(err) : String(err));
    throw new Error(msg);
  }
});

ipcMain.handle('session:stop', async (event, reason) => {
  try {
    const summary = await sessionService.stopSession(reason);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('session:completed', summary);
    }
    return summary;
  } catch (err) {
    console.error('[MAIN session:stop ERROR]', err);
    throw new Error(err && err.message ? err.message : String(err));
  }
});

ipcMain.handle('session:broadcastGuidedCorrection', async (event, payload) => {
  try {
    return await sessionService.broadcastGuidedCorrection(payload);
  } catch (err) {
    console.error('[MAIN session:broadcastGuidedCorrection ERROR]', err);
    throw new Error(err && err.message ? err.message : String(err));
  }
});

ipcMain.handle('session:broadcastMicroExercise', async (event, payload) => {
  try {
    return await sessionService.broadcastMicroExercise(payload);
  } catch (err) {
    console.error('[MAIN session:broadcastMicroExercise ERROR]', err);
    throw new Error(err && err.message ? err.message : String(err));
  }
});

ipcMain.handle('session:broadcastModelSpeech', async (event, payload) => {
  try {
    return await sessionService.broadcastModelSpeech(payload);
  } catch (err) {
    console.error('[MAIN session:broadcastModelSpeech ERROR]', err);
    throw new Error(err && err.message ? err.message : String(err));
  }
});

ipcMain.handle('session:closeRoom', async () => {
  try {
    return await sessionService.closeRoomDefinitively();
  } catch (err) {
    console.error('[MAIN session:closeRoom ERROR]', err);
    throw new Error(err && err.message ? err.message : String(err));
  }
});

// Carga e importación de reportes pedagógicos HTML
ipcMain.handle('report:load', async () => {
  try {
    const focusedWindow = BrowserWindow.getFocusedWindow() || mainWindow;
    const result = await dialog.showOpenDialog(focusedWindow || null, {
      title: 'Cargar Reporte HTML de Sesión',
      filters: [
        { name: 'HTML Reports', extensions: ['html', 'htm'] }
      ],
      properties: ['openFile']
    });

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { canceled: true, filePath: null, htmlContent: null };
    }

    const filePath = result.filePaths[0];
    const htmlContent = fs.readFileSync(filePath, 'utf-8');
    return { canceled: false, filePath, htmlContent };
  } catch (err) {
    console.error('[MAIN report:load ERROR]', err);
    throw new Error(err && err.message ? err.message : String(err));
  }
});

// ==============================================================================
// PUENTE LOCAL OPCIONAL (ELT LIVE <-> AISA) EN 127.0.0.1:47821
// ==============================================================================

const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = 47821;
const VALID_CEFR_LEVELS = new Set(['A1', 'A2', 'B1', 'B2', 'C1', 'C2']);
const VALID_DURATIONS = new Set([5, 10, 15]);

let bridgeHttpServer = null;
let bridgeWss = null;

const bridgeState = {
  sessionActive: false,
  sessionId: null,
  sessionCode: null,
  studentId: null,
  studentName: '',
  studentLevel: 'B1',
  durationMinutes: 10,
  queue: [],
  isProcessingQueue: false,
  recentContext: ''
};

function sendBridgeJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Payload demasiado grande'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

async function processBridgeAudioQueue() {
  if (bridgeState.isProcessingQueue) return;
  bridgeState.isProcessingQueue = true;

  try {
    while (bridgeState.queue.length > 0) {
      if (!bridgeState.sessionActive) {
        bridgeState.queue.length = 0;
        break;
      }

      const item = bridgeState.queue.shift();
      if (!item || !item.audioBase64) continue;

      try {
        const audioBuffer = Buffer.from(item.audioBase64, 'base64');
        const result = await geminiService.transcribeAudio(
          audioBuffer,
          item.mimeType || 'audio/webm',
          bridgeState.recentContext || '',
          { timeoutMs: 6000, preferFastModel: true }
        );

        const transcript = (typeof result === 'string' ? result : (result?.transcript || '')).trim();
        const pronunciationIssues = (typeof result === 'object' && Array.isArray(result?.pronunciationIssues))
          ? result.pronunciationIssues
          : [];

        if (transcript) {
          bridgeState.recentContext = `${bridgeState.recentContext} ${transcript}`.trim().slice(-300);

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('bridge:transcriptSegment', {
              role: item.role,
              segmentText: transcript,
              pronunciationIssues
            });
          }
        }
      } catch (err) {
        console.warn(`[BRIDGE] Error transcribiendo audio (${item.role}):`, err?.message || err);
      }
    }
  } finally {
    bridgeState.isProcessingQueue = false;
  }
}

function startBridgeServer() {
  if (bridgeHttpServer) return;

  bridgeHttpServer = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', `http://${BRIDGE_HOST}:${BRIDGE_PORT}`).pathname;
    } catch (_) {}

    try {
      if (req.method === 'GET' && pathname === '/api/bridge/status') {
        sendBridgeJson(res, 200, {
          ok: true,
          app: 'AISA',
          sessionActive: Boolean(bridgeState.sessionActive)
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bridge/students') {
        const rows = dbService.getStudents() || [];
        const students = rows.map((s) => ({
          id: s.id,
          name: s.name,
          default_level: s.default_level || 'B1'
        }));
        sendBridgeJson(res, 200, { ok: true, students });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/bridge/session/start') {
        const body = await readJsonBody(req);
        const rawName = typeof body.studentName === 'string' ? body.studentName.trim() : '';
        const studentName = rawName || 'Estudiante';
        const rawLevel = typeof body.studentLevel === 'string' ? body.studentLevel.trim().toUpperCase() : 'B1';
        const studentLevel = VALID_CEFR_LEVELS.has(rawLevel) ? rawLevel : 'B1';
        const parsedDuration = Number(body.durationMinutes);
        const durationMinutes = VALID_DURATIONS.has(parsedDuration) ? parsedDuration : 10;

        // Buscar alumno existente en SQLite o crearlo / actualizar su nivel
        const existingList = dbService.getStudents() || [];
        let student = existingList.find(
          (s) => s.name && s.name.trim().toLowerCase() === studentName.toLowerCase()
        );

        if (student) {
          if (body.studentLevel && student.default_level !== studentLevel) {
            student = dbService.updateStudent(student.id, { defaultLevel: studentLevel }) || {
              ...student,
              default_level: studentLevel
            };
          }
        } else {
          student = dbService.createStudent(studentName, studentLevel, 'Sincronizado vía puente ELT Live');
        }

        const sessionCode = `BRIDGE-${Math.floor(100 + Math.random() * 900)}`;
        let createdSession = null;
        try {
          if (student && student.id) {
            createdSession = dbService.createSession(student.id, sessionCode, durationMinutes);
          }
        } catch (dbErr) {
          console.warn('[BRIDGE] Aviso al crear registro de sesión en SQLite:', dbErr?.message || dbErr);
        }

        bridgeState.sessionActive = true;
        bridgeState.sessionId = createdSession ? createdSession.id : null;
        bridgeState.sessionCode = sessionCode;
        bridgeState.studentId = student ? student.id : null;
        bridgeState.studentName = student ? student.name : studentName;
        bridgeState.studentLevel = (student && student.default_level) ? student.default_level : studentLevel;
        bridgeState.durationMinutes = durationMinutes;
        bridgeState.queue = [];
        bridgeState.recentContext = '';

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('bridge:startSession', {
            studentId: bridgeState.studentId,
            studentName: bridgeState.studentName,
            studentLevel: bridgeState.studentLevel,
            durationMinutes: bridgeState.durationMinutes,
            sessionCode: bridgeState.sessionCode,
            sessionId: bridgeState.sessionId
          });
        }

        sendBridgeJson(res, 200, {
          ok: true,
          sessionActive: true,
          sessionCode: bridgeState.sessionCode,
          sessionId: bridgeState.sessionId,
          student: {
            id: bridgeState.studentId,
            name: bridgeState.studentName,
            default_level: bridgeState.studentLevel
          },
          durationMinutes: bridgeState.durationMinutes
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/bridge/session/stop') {
        bridgeState.sessionActive = false;
        bridgeState.queue.length = 0;

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('bridge:stopSession', { reason: 'bridge_stopped' });
        }

        sendBridgeJson(res, 200, { ok: true, sessionActive: false });
        return;
      }

      sendBridgeJson(res, 404, { ok: false, error: 'Endpoint no encontrado' });
    } catch (err) {
      console.error('[BRIDGE HTTP ERROR]', err);
      sendBridgeJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
  });

  bridgeWss = new WebSocketServer({ noServer: true });

  bridgeWss.on('connection', (ws) => {
    console.log('[BRIDGE WS] Cliente conectado a /ws/bridge-audio');

    ws.on('message', (rawData) => {
      if (!bridgeState.sessionActive) {
        return; // Ignorar audio sin consumir tokens si no hay sesión puente activa
      }

      let msg = null;
      try {
        msg = JSON.parse(rawData.toString('utf8'));
      } catch (_) {
        return;
      }

      if (!msg || msg.type !== 'audio_chunk') return;
      const role = msg.role === 'teacher' ? 'teacher' : (msg.role === 'student' ? 'student' : null);
      if (!role || typeof msg.audioBase64 !== 'string' || !msg.audioBase64.trim()) return;

      bridgeState.queue.push({
        role,
        audioBase64: msg.audioBase64,
        mimeType: msg.mimeType || 'audio/webm'
      });

      processBridgeAudioQueue();
    });

    ws.on('error', (err) => {
      console.warn('[BRIDGE WS] Error en socket cliente:', err?.message || err);
    });
  });

  bridgeHttpServer.on('upgrade', (request, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(request.url || '/', `http://${BRIDGE_HOST}:${BRIDGE_PORT}`).pathname;
    } catch (_) {}

    if (pathname === '/ws/bridge-audio') {
      bridgeWss.handleUpgrade(request, socket, head, (ws) => {
        bridgeWss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  bridgeHttpServer.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.warn(`[BRIDGE] Puerto ${BRIDGE_HOST}:${BRIDGE_PORT} ocupado. El puente local se omitirá sin afectar la app.`);
    } else {
      console.warn('[BRIDGE] Error en servidor local:', err?.message || err);
    }
    bridgeHttpServer = null;
    bridgeWss = null;
  });

  bridgeHttpServer.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
    console.log(`[BRIDGE] Servidor puente local activo en http://${BRIDGE_HOST}:${BRIDGE_PORT} (WS: /ws/bridge-audio)`);
  });
}

function stopBridgeServer() {
  bridgeState.sessionActive = false;
  bridgeState.queue.length = 0;

  if (bridgeWss) {
    try {
      bridgeWss.clients.forEach((client) => {
        try { client.terminate(); } catch (_) {}
      });
      bridgeWss.close();
    } catch (_) {}
    bridgeWss = null;
  }

  if (bridgeHttpServer) {
    try {
      bridgeHttpServer.close();
    } catch (_) {}
    bridgeHttpServer = null;
  }
}

ipcMain.handle('bridge:notifyStopped', async () => {
  bridgeState.sessionActive = false;
  bridgeState.queue.length = 0;
  return { ok: true, sessionActive: false };
});

// Ciclo de vida de la aplicación
app.whenReady().then(() => {
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.efl.iaspeakingassistant');
  }
  createWindow();
  startBridgeServer();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  stopBridgeServer();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

