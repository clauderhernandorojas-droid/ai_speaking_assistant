/**
 * Gemini Service: Transcripción de Audio Multimodal y Evaluación IELTS con Gemini API
 */

const https = require('https');
const path = require('path');
const fs = require('fs');

// Asegurar carga de .env en desarrollo y producción (app.isPackaged)
(() => {
  let envPath = null;
  try {
    const electron = require('electron');
    const electronApp = electron.app || electron.remote?.app;
    if (electronApp && electronApp.isPackaged && process.resourcesPath) {
      const prodEnv = path.join(process.resourcesPath, '.env');
      if (fs.existsSync(prodEnv)) envPath = prodEnv;
    }
  } catch (_) {}
  if (!envPath && process.resourcesPath) {
    const prodEnv = path.join(process.resourcesPath, '.env');
    if (fs.existsSync(prodEnv)) envPath = prodEnv;
  }
  if (!envPath) {
    const devEnv = path.join(__dirname, '..', '..', '.env');
    if (fs.existsSync(devEnv)) envPath = devEnv;
  }
  if (envPath) {
    require('dotenv').config({ path: envPath, override: false });
  }
})();

class GeminiService {
  constructor() {
    // Modelo primario rápido por defecto
    this.primaryModel = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
    
    // Lista de modelos de fallback prioritarios
    this.fallbackModels = [
      'gemini-3.8-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite'
    ];

    if (process.env.GEMINI_MODEL && !this.fallbackModels.includes(process.env.GEMINI_MODEL)) {
      this.fallbackModels.unshift(process.env.GEMINI_MODEL);
    }
  }

  getApiKey() {
    return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  }

  _createAbortError(message = 'Análisis cancelado por el usuario.') {
    const err = new Error(message);
    err.name = 'AbortError';
    err.isAborted = true;
    return err;
  }

  _isAbortError(err, abortSignal = null) {
    return Boolean(abortSignal?.aborted || err?.isAborted || err?.name === 'AbortError');
  }

  _sleep(ms, abortSignal = null) {
    if (abortSignal?.aborted) {
      return Promise.reject(this._createAbortError());
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(this._createAbortError());
      };
      if (abortSignal) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /**
   * Petición HTTP nativa a Gemini con soporte IPv4 garantizado para Windows,
   * reintentos automáticos para Error 503 (High Demand), cancelación inmediata y fallback entre modelos.
   */
  async requestGemini(endpoint, payload, timeoutMs = 15000, preferredModels = null, options = {}) {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error('No se encontró GEMINI_API_KEY ni GOOGLE_API_KEY en variables de entorno.');
    }

    const abortSignal = options?.abortSignal || null;
    const modelTimeouts = options?.modelTimeouts || null;
    const max503Retries = typeof options?.max503Retries === 'number' ? options.max503Retries : 2;

    if (abortSignal?.aborted) {
      throw this._createAbortError();
    }

    let lastError = null;
    const rawModels = Array.isArray(preferredModels) && preferredModels.length > 0
      ? preferredModels
      : this.fallbackModels;
    // Deduplicar modelos para evitar llamadas duplicadas si GEMINI_MODEL coincide con un fallback
    const modelsToTry = [...new Set(rawModels.filter(Boolean))];

    // Iterar por la lista de modelos
    for (let modelIndex = 0; modelIndex < modelsToTry.length; modelIndex++) {
      const model = modelsToTry[modelIndex];
      const hasNextModel = modelIndex < modelsToTry.length - 1;
      if (abortSignal?.aborted) {
        throw this._createAbortError();
      }

      const effectiveTimeoutMs = typeof modelTimeouts === 'function'
        ? modelTimeouts(model, modelIndex)
        : (Array.isArray(modelTimeouts) && modelTimeouts[modelIndex] ? modelTimeouts[modelIndex] : timeoutMs);

      let attempt = 0;

      while (attempt <= max503Retries) {
        if (abortSignal?.aborted) {
          throw this._createAbortError();
        }

        try {
          // Adaptar payload dinámicamente según el modelo:
          // Si ya se especificó thinkingBudget (ej. { thinkingBudget: 0 }), respetarlo en 3.8 y 3.5.
          // Si no se especificó thinkingConfig, usar thinkingLevel: 'LOW' solo en 3.8 y omitirlo en 3.5-*.
          let adaptedPayload = payload;
          if (payload && typeof payload === 'object') {
            adaptedPayload = JSON.parse(JSON.stringify(payload));
            if (!adaptedPayload.generationConfig) {
              adaptedPayload.generationConfig = {};
            }
            const existingThinking = adaptedPayload.generationConfig.thinkingConfig;
            const hasExplicitBudget = existingThinking && typeof existingThinking.thinkingBudget === 'number';
            if (hasExplicitBudget) {
              // Conservar thinkingBudget explícito (verificado compatible en gemini-3.8-flash y gemini-3.5-flash)
              adaptedPayload.generationConfig.thinkingConfig = { thinkingBudget: existingThinking.thinkingBudget };
            } else if (model.includes('3.8')) {
              adaptedPayload.generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
            } else {
              delete adaptedPayload.generationConfig.thinkingConfig;
            }
          }

          const result = await this.executeHttpRequest(model, endpoint, adaptedPayload, apiKey, effectiveTimeoutMs, abortSignal);
          return result;
        } catch (err) {
          lastError = err;

          // Cancelación inmediata: no reintentar ni pasar a fallback
          if (this._isAbortError(err, abortSignal)) {
            throw this._createAbortError();
          }

          // Manejo de Error 503 (Picos de alta demanda)
          if (err.message && (err.message.includes('503') || err.message.includes('high demand') || err.message.includes('spikes in demand'))) {
            attempt++;
            if (attempt <= max503Retries) {
              console.warn(`[GEMINI] Pico de demanda (503) en '${model}'. Reintentando (${attempt}/${max503Retries}) en 1.5 segundos...`);
              await this._sleep(1500, abortSignal);
              continue;
            } else if (hasNextModel) {
              console.warn(`[GEMINI] Pico de demanda (503) en '${model}'. Cambiando al siguiente modelo de fallback ('${modelsToTry[modelIndex + 1]}')...`);
              break;
            } else {
              console.warn(`[GEMINI] Pico de demanda (503) en el último modelo '${model}'. Cadena de fallback agotada.`);
              break;
            }
          }

          // Si el modelo da Timeout, 404, 400 (ej. incompatibilidad INVALID_ARGUMENT) o 429 (cuota agotada), cambiar al siguiente modelo si existe
          if (err.message && (
            err.message.includes('Timeout') ||
            err.message.includes('404') ||
            err.message.includes('NOT_FOUND') ||
            err.message.includes('400') ||
            err.message.includes('INVALID_ARGUMENT') ||
            err.message.includes('429') ||
            err.message.includes('quota')
          )) {
            if (hasNextModel) {
              console.warn(`[GEMINI] Modelo '${model}' falló (${err.message.slice(0, 100)}). Probando fallback '${modelsToTry[modelIndex + 1]}'...`);
            } else {
              console.warn(`[GEMINI] Último modelo '${model}' falló (${err.message.slice(0, 100)}). No quedan más modelos de fallback.`);
            }
            break;
          }

          // Otros errores de red/cliente: lanzar de inmediato
          throw err;
        }
      }
    }

    throw lastError;
  }

  executeHttpRequest(model, endpoint, payload, apiKey, timeoutMs = 15000, abortSignal = null) {
    return new Promise((resolve, reject) => {
      if (abortSignal?.aborted) {
        return reject(this._createAbortError());
      }

      let settled = false;
      let hardTimeoutTimer = null;
      let req = null;

      const cleanup = () => {
        if (hardTimeoutTimer) {
          clearTimeout(hardTimeoutTimer);
          hardTimeoutTimer = null;
        }
        if (abortSignal && onAbort) {
          abortSignal.removeEventListener('abort', onAbort);
        }
        if (req) {
          try {
            req.setTimeout(0);
          } catch (_) {}
        }
      };
      const finishResolve = (data) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(data);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const postData = JSON.stringify(payload);
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:${endpoint}?key=${apiKey}`;

      const options = {
        method: 'POST',
        family: 4, // Forzar IPv4 en Windows para evitar demoras de resolución IPv6
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData)
        }
      };

      req = https.request(url, options, (res) => {
        let responseBody = '';
        res.on('data', chunk => responseBody += chunk);
        res.on('end', () => {
          if (abortSignal?.aborted) {
            return finishReject(this._createAbortError());
          }
          // Si el estado HTTP es de error, imprimir el cuerpo crudo devuelto por Google
          if (res.statusCode < 200 || res.statusCode >= 300) {
            console.error(`[GEMINI HTTP ${res.statusCode} ERROR BODY]:\n`, responseBody);
            try {
              const errJson = JSON.parse(responseBody);
              return finishReject(new Error(`[Gemini API Error ${res.statusCode}]: ${errJson.error?.message || responseBody}`));
            } catch (_) {
              return finishReject(new Error(`[Gemini HTTP ${res.statusCode}]: ${responseBody}`));
            }
          }

          try {
            const data = JSON.parse(responseBody);
            if (data.error) {
              console.error('[GEMINI API RAW ERROR RESPONSE]:', JSON.stringify(data, null, 2));
              return finishReject(new Error(`[Gemini API Error ${data.error.code}]: ${data.error.message}`));
            }

            // Monitoreo de consumo y tokens por clase
            if (data.usageMetadata) {
              const u = data.usageMetadata;
              console.log(`[GEMINI USAGE] Modelo: ${model} | Prompt: ${u.promptTokenCount || 0} tok | Candidatos: ${u.candidatesTokenCount || 0} tok | Total: ${u.totalTokenCount || 0} tok`);
            }

            finishResolve(data);
          } catch (e) {
            finishReject(new Error(`Error al parsear respuesta JSON de Gemini: ${e.message} - Body: ${responseBody.slice(0, 300)}`));
          }
        });
      });

      const onAbort = () => {
        const abortErr = this._createAbortError();
        console.log(`[GEMINI] Cancelando petición HTTP activa hacia '${model}'...`);
        try {
          req.destroy(abortErr);
        } catch (_) {}
        finishReject(abortErr);
      };

      if (abortSignal) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      // Timeout total de pared (wall-clock) acotado con limpieza garantizada
      hardTimeoutTimer = setTimeout(() => {
        const timeoutErr = new Error(`Timeout de ${Math.round(timeoutMs / 1000)} segundos alcanzado al consultar Gemini (${model}).`);
        timeoutErr.isTimeout = true;
        try {
          req.destroy(timeoutErr);
        } catch (_) {}
        finishReject(timeoutErr);
      }, timeoutMs);

      req.on('error', (err) => {
        if (this._isAbortError(err, abortSignal)) {
          return finishReject(this._createAbortError());
        }
        if (err?.isTimeout) {
          return finishReject(err);
        }
        console.error(`[GEMINI ERROR RED (${model})]:`, err.message || err);
        finishReject(err);
      });

      req.write(postData);
      req.end();
    });
  }

  /**
   * Transcribe un archivo de audio (WebM, WAV, MP4, etc.) usando Gemini Multimodal
   * y extrae estructuradamente observaciones acústicas de pronunciación en una sola pasada.
   * @param {Buffer} audioBuffer Buffer binario completo del audio concatenado
   * @param {string} mimeType Tipo MIME (ej. 'audio/webm', 'audio/wav')
   * @param {string} previousContext Contexto previo inmediato del segmento anterior
   * @returns {Promise<{ transcript: string, pronunciationIssues: Array<{ word: string, heardAs: string, issue: string }> }>} Objeto plano serializable puro
   */
  async transcribeAudio(audioBuffer, mimeType = 'audio/webm', previousContext = '', options = {}) {
    const apiKey = this.getApiKey();
    console.log('[GEMINI] Clave encontrada:', !!apiKey, 'Longitud:', apiKey ? apiKey.length : 0);

    if (!audioBuffer || audioBuffer.length === 0) {
      throw new Error('El buffer de audio está vacío.');
    }

    let cleanMimeType = (mimeType || 'audio/webm').split(';')[0].trim().toLowerCase();
    if (!cleanMimeType.startsWith('audio/')) {
      cleanMimeType = 'audio/webm';
    }

    console.log(`[GEMINI] Enviando audio multimodal: ${audioBuffer.length} bytes, MIME: ${cleanMimeType}`);
    const base64Data = audioBuffer.toString('base64');

    // Sanitizar previousContext antes de inyectarlo en el prompt:
    // Elimina cualquier residuo de JSON ("transcript", "pronunciationIssues", {, }) antes de recortar los últimos 250 caracteres
    let cleanContext = (previousContext || '')
      .replace(/"transcript"\s*:\s*/gi, '')
      .replace(/"pronunciationIssues"\s*:\s*/gi, '')
      .replace(/[{}\[\]"]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (cleanContext.length > 250) {
      cleanContext = cleanContext.slice(-250).trim();
    }

    let promptText = `Transcribe the audio verbatim in English and analyze audible pronunciation.
Return strictly a JSON object with this exact schema:
{
  "transcript": "exact verbatim words spoken, or empty string if silent",
  "pronunciationIssues": [
    {
      "word": "word as intended or spoken",
      "heardAs": "approximate IPA transcription of how the student actually pronounced the word, e.g. /ˈsaʊ.sɪdʒ/",
      "issue": "brief description of the phonological or stress error"
    }
  ]
}
RULES:
1. "transcript": Verbatim spoken words in English without fixing grammar. If silent or no speech, set "transcript": "".
2. "pronunciationIssues": Report ONLY words with audible, genuine phonetic errors, mispronounced sounds, silent letter mistakes, or incorrect word stress. Always put an approximate IPA transcription in slashes (/.../) in "heardAs" showing how the student actually said the word. If pronunciation is clear or acceptable, set "pronunciationIssues": []. Do NOT invent issues if there are none.`;

    if (cleanContext) {
      promptText += `\nCRITICAL CONTEXT: The text below represents the exact end of the immediately preceding audio segment (the first ~300ms of this audio may overlap with it). You MUST NEVER repeat or re-transcribe any words or phrases that already appear at the end of this preceding context. Only transcribe genuinely new speech:
"${cleanContext}"`;
    }

    // Configuración estricta JSON con schema obligatorio para obligar al modelo a devolver exclusivamente el objeto JSON y evitar prosa de razonamiento
    const payload = {
      contents: [
        {
          parts: [
            {
              text: promptText
            },
            {
              inlineData: {
                mimeType: cleanMimeType,
                data: base64Data
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 600,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            transcript: { type: 'STRING' },
            pronunciationIssues: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  word: { type: 'STRING' },
                  heardAs: { type: 'STRING' },
                  issue: { type: 'STRING' }
                },
                required: ['word', 'heardAs', 'issue']
              }
            }
          },
          required: ['transcript', 'pronunciationIssues']
        }
      }
    };

    // Timeout configurable (15000ms por defecto; ej. 6000ms en transcripción rápida del puente)
    const timeoutMs = (typeof options?.timeoutMs === 'number' && options.timeoutMs > 0)
      ? options.timeoutMs
      : 15000;

    // Cadena de modelos: si preferFastModel está activo (puente rápido), priorizar gemini-3.5-flash
    // manteniendo toda la cadena de fallback intacta y deduplicada
    const defaultModels = options?.preferFastModel
      ? ['gemini-3.5-flash', 'gemini-3.5-flash-lite', this.primaryModel || 'gemini-3.8-flash']
      : [this.primaryModel || 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'];

    const transcribeModels = [...new Set(
      (Array.isArray(options?.preferredModels) && options.preferredModels.length > 0)
        ? options.preferredModels
        : defaultModels
    )];

    try {
      const result = await this.requestGemini('generateContent', payload, timeoutMs, transcribeModels);
      let rawText = result?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      rawText = rawText.trim();

      // Encabezados meta explícitos de razonamiento interno del modelo prohibidos
      // (sin descartar frases habladas legítimas que comiencen con "Let's" o "Now")
      const forbiddenAnalysisPatterns = [
        /The user wants(\s+a\s+verbatim)?/i,
        /Audio playback:/i,
        /Word check:/i,
        /Let's\s+re-listen/i,
        /Let's\s+check\s+pronunciation/i,
        /Let's\s+format\s+JSON/i,
        /Context:\s*["']/i
      ];

      const containsForbiddenNotes = (str) => {
        if (!str || typeof str !== 'string') return false;
        return forbiddenAnalysisPatterns.some(pattern => pattern.test(str));
      };

      // 1. Limpiar fences markdown
      let cleanJson = rawText
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();

      let parsed = null;

      // Intentar parsear el JSON directamente si contiene llaves
      if (cleanJson.startsWith('{') && cleanJson.endsWith('}')) {
        try {
          const direct = JSON.parse(cleanJson);
          if (direct && typeof direct === 'object' && typeof direct.transcript === 'string') {
            parsed = direct;
          }
        } catch (_) {}
      }

      // Si no se parseó directamente, buscar el primer objeto JSON válido { ... } que contenga "transcript"
      if (!parsed && cleanJson.includes('"transcript"')) {
        const objectMatches = cleanJson.match(/\{[\s\S]*?\}/g) || [];
        for (const candidate of objectMatches) {
          if (candidate.includes('"transcript"')) {
            try {
              const obj = JSON.parse(candidate);
              if (obj && typeof obj === 'object' && typeof obj.transcript === 'string') {
                parsed = obj;
                break;
              }
            } catch (_) {}
          }
        }

        if (!parsed) {
          const firstBrace = cleanJson.indexOf('{');
          const lastBrace = cleanJson.lastIndexOf('}');
          if (firstBrace !== -1 && lastBrace > firstBrace) {
            const candidate = cleanJson.substring(firstBrace, lastBrace + 1);
            if (candidate.includes('"transcript"')) {
              try {
                const obj = JSON.parse(candidate);
                if (obj && typeof obj === 'object' && typeof obj.transcript === 'string') {
                  parsed = obj;
                }
              } catch (_) {}
            }
          }
        }
      }

      let text = '';
      let pronunciationIssues = [];

      if (parsed && typeof parsed === 'object') {
        text = typeof parsed.transcript === 'string' ? parsed.transcript.trim() : '';
        if (Array.isArray(parsed.pronunciationIssues)) {
          pronunciationIssues = parsed.pronunciationIssues.filter(item => item && (item.word || item.issue));
        }
      } else {
        // 2. Si JSON.parse falla, intentar extraer el string de "transcript"\s*:\s*"((?:\\.|[^"\\])*)" con regex
        const transcriptRegexMatch = cleanJson.match(/"transcript"\s*:\s*"((?:\\.|[^"\\])*)"/);
        if (transcriptRegexMatch && transcriptRegexMatch[1] !== undefined) {
          try {
            text = JSON.parse(`"${transcriptRegexMatch[1]}"`).trim();
          } catch (_) {
            text = transcriptRegexMatch[1].trim();
          }

          const issuesMatch = cleanJson.match(/"pronunciationIssues"\s*:\s*(\[[^\]]*\])/);
          if (issuesMatch) {
            try {
              const issuesArr = JSON.parse(issuesMatch[1]);
              if (Array.isArray(issuesArr)) {
                pronunciationIssues = issuesArr.filter(item => item && (item.word || item.issue));
              }
            } catch (_) {}
          }
        } else {
          // 3. PROHIBIDO hacer fallback devolviendo rawText crudo cuando contenga notas de análisis o llaves { sin parsear
          if (containsForbiddenNotes(cleanJson) || cleanJson.includes('{') || cleanJson.includes('}')) {
            console.warn('[GEMINI transcribeAudio] Texto no parseable contiene notas de análisis o llaves sin procesar. Descartando para no contaminar transcript.');
            return { transcript: '', pronunciationIssues: [] };
          }
          text = cleanJson;
        }
      }

      // Validación estricta final: el transcript extraído NO puede contener notas de análisis ni llaves
      if (containsForbiddenNotes(text) || text.includes('{') || text.includes('}')) {
        console.warn('[GEMINI transcribeAudio] El transcript extraído contiene notas de análisis o llaves. Descartando:', text);
        return { transcript: '', pronunciationIssues: [] };
      }

      // Limpiar comillas, prefijos residuales del prompt o alucinaciones de formato
      text = text.replace(/^["']|["']$/g, '').trim();
      text = text.replace(/^(and\s+)?output\s+only\s+the\s+transcribed\s+text:?\s*/i, '');
      text = text.replace(/^transcribed\s+text:?\s*/i, '');
      text = text.replace(/^transcription:?\s*/i, '');

      // Descartar si el audio fue silencio o devolvió tokens de silencio
      if (
        !text ||
        text.toUpperCase().includes('[SILENCE]') ||
        text.toLowerCase() === 'silence' ||
        text.toLowerCase() === '[silence].' ||
        text.toLowerCase() === '""' ||
        text.toLowerCase() === "''" ||
        text.toLowerCase() === 'empty string' ||
        text.toLowerCase() === 'empty string.'
      ) {
        text = '';
      }

      const cleanTranscript = text.trim();

      // Objeto estructurado plano serializable puro (sin métodos adjuntos para compatibilidad total con Structured Clone de Electron IPC)
      return {
        transcript: cleanTranscript,
        pronunciationIssues
      };
    } catch (err) {
      console.error('[GEMINI ERROR DETALLADO]:', err);
      throw err;
    }
  }

  /**
   * Evalúa las intervenciones con Gemini contra los Band Descriptors de IELTS
   * con timeouts holgados (90s principal, 45s fallback), thinkingBudget: 0
   * y cancelación inmediata vía abortSignal.
   */
  async evaluateTranscript({ teacherContext, studentUtterance, studentLevel, systemPrompt, highPrecision = false, abortSignal = null }) {
    if (abortSignal?.aborted) {
      throw this._createAbortError();
    }

    const apiKey = this.getApiKey();
    console.log('[GEMINI] Clave encontrada:', !!apiKey, 'Longitud:', apiKey ? apiKey.length : 0);

    const normLevel = (studentLevel || 'B1').toUpperCase().trim();
    const rawUtterance = String(studentUtterance || '');
    const hasLabeledDialogue = /\bDOCENTE:\s*/i.test(rawUtterance) && /\bESTUDIANTE:\s*/i.test(rawUtterance);
    const teacherContextLine = (!hasLabeledDialogue && teacherContext)
      ? `TEACHER'S CONTEXT / QUESTION: "${teacherContext}"\n`
      : '';

    const payload = {
      contents: [
        {
          parts: [
            {
              text: `${systemPrompt}

${teacherContextLine}TRANSCRIPTION (MAY INCLUDE 'DOCENTE:' AND 'ESTUDIANTE:' TURNS):
"""
${rawUtterance}
"""
CONFIRMED STUDENT CEFR LEVEL: "${normLevel}"

Analyze according to all instructions and output ONLY valid JSON without markdown wrapping.`
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 8192,
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingBudget: 0 }
      }
    };

    // Usar gemini-3.8-flash como modelo principal (90s), y fallback acotado (45s) deduplicado
    // con cancelación real disponible en cualquier momento desde el botón Detener
    const evaluationModels = [...new Set(
      highPrecision
        ? [this.primaryModel || 'gemini-3.8-flash', 'gemini-3.5-flash']
        : [this.primaryModel || 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite']
    )];

    console.log(`[GEMINI evaluateTranscript] Iniciando (${highPrecision ? 'Alta Precisión' : 'Económico'} - modelos: ${evaluationModels.join(' -> ')} - timeout: 90s principal / 45s fallback - thinkingBudget: 0)...`);
    const result = await this.requestGemini('generateContent', payload, 90000, evaluationModels, {
      abortSignal,
      modelTimeouts: (_model, idx) => (idx === 0 ? 90000 : 45000),
      max503Retries: 0
    });

    if (abortSignal?.aborted) {
      throw this._createAbortError();
    }

    let text = result?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    // Limpiar posibles bloques markdown ```json ... ```
    text = text.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
    const parsed = JSON.parse(text);
    return parsed;
  }

  /**
   * Genera un micro-ejercicio interactivo con IA contrastivo intercalado (6 formatos y polaridad target/contrast)
   * 100% en inglés simple y accesible (A2/B1 teacher language) con cápsula contrastiva y targetPole.
   */
  async generateMicroExercise({ category = 'grammar', studentQuote = '', surgicalCorrection = '', explanation = '', targetLevel = 'B1', preferredType = null, contrastPolarity = 'target', attemptIndex = 0, seed = null, contrastiveCapsule = null } = {}) {
    const exerciseId = `ex_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
    const randomNonce = seed || `${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
    const polarity = (contrastPolarity || 'target').toLowerCase() === 'contrast' ? 'contrast' : 'target';
    const targetPole = polarity === 'contrast' ? 'A' : 'B';

    // 1. Resolución del formato entre los 6 tipos soportados
    const validTypes = [
      'multiple_choice',
      'spot_the_error',
      'key_word_transformation',
      'error_correction_input',
      'sentence_unscramble',
      'open_cloze'
    ];
    const requested = (preferredType || '').toLowerCase().trim();
    let resolvedType = 'multiple_choice';

    if (validTypes.includes(requested)) {
      resolvedType = requested;
    } else {
      // Auto: rotación intercalada según nivel CEFR y número de intento
      const normLevel = (targetLevel || 'B1').toUpperCase().trim();
      const isHighLevel = ['B2', 'C1', 'C2'].includes(normLevel);
      const isUpgrade = (category || '').toLowerCase().includes('upgrade') || (category || '').toLowerCase() === 'c1';

      const highPool = ['key_word_transformation', 'open_cloze', 'error_correction_input', 'spot_the_error', 'sentence_unscramble', 'multiple_choice'];
      const basePool = ['multiple_choice', 'sentence_unscramble', 'spot_the_error', 'open_cloze', 'error_correction_input'];
      const pool = (isUpgrade || isHighLevel) ? highPool : basePool;
      resolvedType = pool[attemptIndex % pool.length] || pool[0];
    }

    console.log(`[GEMINI generateMicroExercise] resolvedType: "${resolvedType}", polarity: "${polarity}" (targetPole: ${targetPole}), attempt: ${attemptIndex}, level: "${targetLevel}", cat: "${category}"`);

    // 2. Construcción de instrucciones y esquema JSON exclusivo para resolvedType en 100% inglés simple
    let typeInstructions = '';
    let jsonSchemaExample = '';

    if (resolvedType === 'spot_the_error') {
      typeInstructions = `TASK: SPOT THE ERROR (Diagnostic Practice)
Create a single coherent English sentence divided into EXACTLY 4 sequential segments.
- EXACTLY ONE segment MUST contain a subtle error based on the active target pole (${targetPole}).
  * If targetPole is "B" (Target): The error violates the Target Rule (Form B).
  * If targetPole is "A" (Contrast): The sentence context requires Form A, but incorrectly overgeneralizes Form B (or vice versa).
- "segments": Array of EXACTLY 4 strings. When read in order (0 -> 1 -> 2 -> 3), they form the full sentence.
- "errorSegmentIndex": Integer (0, 1, 2, or 3) indicating which segment has the error.
- "correctedSegment": The exact replacement string showing how that segment should read.
- "promptSentence": The full sentence as a single coherent string.
- "instruction": "Find and click the segment that contains the error:"`;

      jsonSchemaExample = `{
  "exerciseId": "${exerciseId}",
  "type": "spot_the_error",
  "category": "${category}",
  "contrastPolarity": "${polarity}",
  "targetPole": "${targetPole}",
  "instruction": "Find and click the segment that contains the error:",
  "promptSentence": "Although the team worked very hardly all week, they failed to meet the deadline.",
  "segments": ["Although the team worked", "very hardly all week,", "they failed to meet", "the deadline."],
  "errorSegmentIndex": 1,
  "correctedSegment": "very hard all week,",
  "feedbackExplanation": "Use 'hard' to describe working with high effort. 'Hardly' means almost not at all."
}`;
    } else if (resolvedType === 'key_word_transformation') {
      typeInstructions = `TASK: KEY WORD TRANSFORMATION (Cambridge C1 / B2 Style)
Create a Cambridge-style Key Word Transformation task.
- "baseSentence": A complete, natural sentence presenting the original idea.
- "keyWord": A single invariable pivot word in CAPITAL letters (e.g. "INSTEAD", "USED", "RATHER", "DESPITE", "BY", "ORDER", "PREVENT", "UNLESS", "POINT").
  STRICT RULE: NEVER provide the main verb or simple inflected word alone as the keyWord (e.g. NEVER give "WENT" or "BOUGHT").
- "targetSentenceTemplate": A second sentence with the exact same meaning, containing a blank "___" where the transformed words fit.
- "idealAnswer": The model phrase that fills "___" (MUST contain between 2 and 5 words, including the keyWord).
- "acceptableVariants": Array of 2 to 4 valid grammatical variants that accurately complete the gap using the keyWord.
- "instruction": "Complete the second sentence using the CAPITAL word so that it has the same meaning:"`;

      jsonSchemaExample = `{
  "exerciseId": "${exerciseId}",
  "type": "key_word_transformation",
  "category": "${category}",
  "contrastPolarity": "${polarity}",
  "targetPole": "${targetPole}",
  "instruction": "Complete the second sentence using the CAPITAL word so that it has the same meaning:",
  "baseSentence": "The task was so demanding that we needed external assistance.",
  "keyWord": "SUCH",
  "targetSentenceTemplate": "It was ___ that we needed external assistance.",
  "idealAnswer": "such a demanding task",
  "acceptableVariants": ["such a demanding assignment", "such a demanding job"],
  "feedbackExplanation": "Use 'such + a/an + adjective + noun' to replace 'so + adjective' with extra emphasis."
}`;
    } else if (resolvedType === 'error_correction_input') {
      typeInstructions = `TASK: ERROR CORRECTION INPUT (Proofreading & Correction)
Create a natural sentence containing EXACTLY ONE subtle grammatical, lexical, or collocational error according to polarity (${polarity.toUpperCase()}).
- "faultySentence": The sentence containing the error (unmarked, no highlights or hints).
- "idealAnswer": The complete grammatically correct sentence (or the exact corrected phrase).
- "acceptableVariants": Array of 1 to 3 valid variant corrections (e.g. just the corrected word/phrase vs the full corrected sentence).
- "instruction": "Find the error in the sentence and write the correction:"`;

      jsonSchemaExample = `{
  "exerciseId": "${exerciseId}",
  "type": "error_correction_input",
  "category": "${category}",
  "contrastPolarity": "${polarity}",
  "targetPole": "${targetPole}",
  "instruction": "Find the error in the sentence and write the correction:",
  "faultySentence": "She has visited the historical museum yesterday afternoon.",
  "idealAnswer": "She visited the historical museum yesterday afternoon.",
  "acceptableVariants": ["visited", "She visited the museum yesterday afternoon."],
  "feedbackExplanation": "Use Past Simple with specific finished time expressions like 'yesterday', not Present Perfect."
}`;
    } else if (resolvedType === 'sentence_unscramble') {
      typeInstructions = `TASK: SENTENCE UNSCRAMBLE (Syntax & Collocation Reordering)
Create a natural, idiomatic English sentence demonstrating the grammatical pattern or collocation.
- Break the sentence into EXACTLY 5 or 6 meaningful chunks (not individual words, but logical segments like subject, verb phrase, prepositional phrase).
- "shuffledChunks": Array of the 5 or 6 chunks in RANDOM, scrambled order.
- "correctSentence": The single correct, fluent English sentence with proper punctuation.
- "instruction": "Put the blocks in order to form the correct sentence:"`;

      jsonSchemaExample = `{
  "exerciseId": "${exerciseId}",
  "type": "sentence_unscramble",
  "category": "${category}",
  "contrastPolarity": "${polarity}",
  "targetPole": "${targetPole}",
  "instruction": "Put the blocks in order to form the correct sentence:",
  "shuffledChunks": ["to submit", "before Friday noon", "reminded the staff", "the project report", "the manager"],
  "correctSentence": "The manager reminded the staff to submit the project report before Friday noon.",
  "feedbackExplanation": "Pattern: Subject + verb ('reminded') + person ('the staff') + to-infinitive ('to submit')."
}`;
    } else if (resolvedType === 'open_cloze') {
      typeInstructions = `TASK: OPEN CLOZE (Single-Word Gap Fill)
Create a natural sentence with a single blank "___" that can ONLY be filled by a single functional/grammatical word (preposition, auxiliary, pronoun, determiner, particle, or connector).
- "promptSentence": The sentence with exactly one "___" blank.
- "idealAnswer": A SINGLE English word (no phrases) that accurately completes the gap.
- "acceptableVariants": Array of valid variant words (e.g. contracted form or accepted synonym preposition).
- "instruction": "Type the single exact word that completes the gap:"`;

      jsonSchemaExample = `{
  "exerciseId": "${exerciseId}",
  "type": "open_cloze",
  "category": "${category}",
  "contrastPolarity": "${polarity}",
  "targetPole": "${targetPole}",
  "instruction": "Type the single exact word that completes the gap:",
  "promptSentence": "The team succeeded ___ completing the audit ahead of schedule.",
  "idealAnswer": "in",
  "acceptableVariants": ["in"],
  "feedbackExplanation": "The verb 'succeed' is followed by the preposition 'in' and an -ing verb."
}`;
    } else { // multiple_choice
      typeInstructions = `TASK: MULTIPLE CHOICE (4 Contrastive Options)
Create a brand new sentence with a blank formatted as "___".
- "promptSentence": The new sentence containing "___" (do NOT use identical wording from the student quote).
- "options": Array of EXACTLY 4 realistic options. Exactly 1 is correct based on polarity (${polarity.toUpperCase()}), and 3 are subtle contrastive distractors.
  * When POLARITY is "TARGET" (targetPole: "B"): correct option is Form B (Target Rule); distractors represent Form A or common false analogies.
  * When POLARITY is "CONTRAST" (targetPole: "A"): correct option is Form A (Contrast Rule); distractors represent an overgeneralized Form B.
- "correctIndex": Integer (0, 1, 2, or 3) indicating the correct answer in "options".
- "instruction": "Choose the best option to complete the sentence:"`;

      jsonSchemaExample = `{
  "exerciseId": "${exerciseId}",
  "type": "multiple_choice",
  "category": "${category}",
  "contrastPolarity": "${polarity}",
  "targetPole": "${targetPole}",
  "instruction": "Choose the best option to complete the sentence:",
  "promptSentence": "Despite the tight deadline, the engineering team ___ to finish the prototype.",
  "options": ["managed", "achieved", "succeeded", "could"],
  "correctIndex": 0,
  "feedbackExplanation": "Use 'managed to + verb' to express successfully overcoming a challenge."
}`;
    }

    const capsuleContext = contrastiveCapsule ? `
CONTRASTIVE CAPSULE IN CONTEXT:
- Form A (Pole A): ${contrastiveCapsule.poleA?.label || 'Form A'} -> ${contrastiveCapsule.poleA?.rule || ''} (e.g. "${contrastiveCapsule.poleA?.example || ''}")
- Form B (Target Pole B): ${contrastiveCapsule.poleB?.label || 'Form B'} -> ${contrastiveCapsule.poleB?.rule || ''} (e.g. "${contrastiveCapsule.poleB?.example || ''}")
` : '';

    const systemInstruction = `You are a certified IELTS / Cambridge English Master Teacher designing an interactive contrastive micro-exercise for an English learner at CEFR ${targetLevel} level.
Variation Nonce: ${randomNonce}

DIAGNOSED LEARNER NEED:
- Category: ${category}
- Student's original phrase: "${studentQuote}"
- Teacher's surgical correction: "${surgicalCorrection}"
- Pedagogical explanation: "${explanation}"
${capsuleContext}

LANGUAGE & PEDAGOGICAL CLARITY DIRECTIVE (STRICT 100% ENGLISH):
1. 100% ENGLISH ONLY: All instructions, prompt sentences, options, and explanations MUST be written in English. NEVER output Spanish.
2. GRADED TEACHER LANGUAGE (A2/B1 Level for explanations): Write "feedbackExplanation" and instructions using simple, direct, everyday English (A2/B1 level). Avoid complex linguistic jargon (do NOT use words like "subjunctive", "gerundive", "volition", "aspectual").

STRUCTURAL INTERLEAVING & ACTIVE POLARITY:
- Active Polarity: "${polarity.toUpperCase()}" -> Target Pole: "${targetPole}"
- If targetPole is "B" (Target): The exercise tests correct application of Form B (the Target Rule).
- If targetPole is "A" (Contrast): The exercise tests correct application of Form A (the Contrastive Rule), preventing overgeneralization.

${typeInstructions}

MANDATORY RULES:
1. TRANSFER OF LEARNING: Do NOT reuse the same root verb, noun, or key content word from the student's quote.
2. "feedbackExplanation": Short, simple A2/B1 English explanation (max 20 words).
3. Return ONLY a valid JSON object matching this schema without markdown or comments:
${jsonSchemaExample}`;

    const payload = {
      contents: [
        {
          parts: [{ text: systemInstruction }]
        }
      ],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 1200,
        responseMimeType: 'application/json'
      }
    };

    const exerciseModels = [
      this.primaryModel || 'gemini-3.8-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite'
    ];

    try {
      const result = await this.requestGemini('generateContent', payload, 15000, exerciseModels);
      let text = result?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      text = text.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
      const parsed = JSON.parse(text);

      const parsedTargetPole = (parsed.targetPole && ['A', 'B'].includes(parsed.targetPole))
        ? parsed.targetPole
        : targetPole;

      const baseResult = {
        exerciseId: parsed.exerciseId || exerciseId,
        type: resolvedType,
        category: parsed.category || category,
        contrastPolarity: polarity,
        targetPole: parsedTargetPole,
        contrastiveCapsule: contrastiveCapsule || parsed.contrastiveCapsule || null,
        instruction: parsed.instruction || (
          resolvedType === 'spot_the_error' ? 'Find and click the segment that contains the error:' :
          resolvedType === 'key_word_transformation' ? 'Complete the second sentence using the CAPITAL word so that it has the same meaning:' :
          resolvedType === 'error_correction_input' ? 'Find the error in the sentence and write the correction:' :
          resolvedType === 'sentence_unscramble' ? 'Put the blocks in order to form the correct sentence:' :
          resolvedType === 'open_cloze' ? 'Type the single exact word that completes the gap:' :
          'Choose the best option to complete the sentence:'
        ),
        feedbackExplanation: parsed.feedbackExplanation || explanation || 'Correct answer matching the targeted structure.'
      };

      if (resolvedType === 'spot_the_error') {
        const segs = Array.isArray(parsed.segments) && parsed.segments.length === 4
          ? parsed.segments
          : ['Although the team worked', 'very hardly all week,', 'they failed to meet', 'the deadline.'];
        const errIdx = typeof parsed.errorSegmentIndex === 'number' && parsed.errorSegmentIndex >= 0 && parsed.errorSegmentIndex < 4
          ? parsed.errorSegmentIndex
          : 1;
        return {
          ...baseResult,
          segments: segs,
          errorSegmentIndex: errIdx,
          correctedSegment: parsed.correctedSegment || (segs[errIdx] || 'corrected phrase'),
          promptSentence: parsed.promptSentence || segs.join(' ')
        };
      } else if (resolvedType === 'key_word_transformation') {
        const baseSentence = parsed.baseSentence || 'The task was so demanding that we needed external assistance.';
        const keyWord = (parsed.keyWord || 'SUCH').toUpperCase().trim();
        const targetSentenceTemplate = parsed.targetSentenceTemplate || 'It was ___ that we needed external assistance.';
        const idealAnswer = (parsed.idealAnswer || 'such a demanding task').trim();
        let variants = Array.isArray(parsed.acceptableVariants)
          ? parsed.acceptableVariants.map(v => (v || '').trim()).filter(Boolean)
          : [];

        if (idealAnswer.includes("'")) {
          const expanded = idealAnswer
            .replace(/'d\b/g, ' would')
            .replace(/'ve\b/g, ' have')
            .replace(/'re\b/g, ' are')
            .replace(/'m\b/g, ' am')
            .replace(/'s\b/g, ' is')
            .replace(/n't\b/g, ' not');
          if (expanded !== idealAnswer && !variants.includes(expanded)) {
            variants.push(expanded);
          }
        }
        if (idealAnswer.includes('would ') || idealAnswer.includes('have ') || idealAnswer.includes('not ')) {
          const contracted = idealAnswer
            .replace(/\bwould\b/g, "'d")
            .replace(/\bhave\b/g, "'ve")
            .replace(/\bare\b/g, "'re")
            .replace(/\bis\b/g, "'s")
            .replace(/\bnot\b/g, "n't");
          if (contracted !== idealAnswer && !variants.includes(contracted)) {
            variants.push(contracted);
          }
        }

        return {
          ...baseResult,
          baseSentence,
          keyWord,
          targetSentenceTemplate,
          idealAnswer,
          acceptableVariants: variants
        };
      } else if (resolvedType === 'error_correction_input') {
        return {
          ...baseResult,
          faultySentence: parsed.faultySentence || 'She has visited the historical museum yesterday afternoon.',
          idealAnswer: (parsed.idealAnswer || 'She visited the historical museum yesterday afternoon.').trim(),
          acceptableVariants: Array.isArray(parsed.acceptableVariants) ? parsed.acceptableVariants : ['visited']
        };
      } else if (resolvedType === 'sentence_unscramble') {
        const chunks = Array.isArray(parsed.shuffledChunks) && parsed.shuffledChunks.length >= 4
          ? parsed.shuffledChunks
          : ['to submit', 'before Friday noon', 'reminded the staff', 'the project report', 'the manager'];
        return {
          ...baseResult,
          shuffledChunks: chunks,
          correctSentence: parsed.correctSentence || 'The manager reminded the staff to submit the project report before Friday noon.'
        };
      } else if (resolvedType === 'open_cloze') {
        const rawSentence = parsed.promptSentence || 'The team succeeded ___ completing the audit ahead of schedule.';
        const sentenceWithGap = rawSentence.includes('___') ? rawSentence : `${rawSentence} ___`;
        return {
          ...baseResult,
          promptSentence: sentenceWithGap,
          idealAnswer: (parsed.idealAnswer || 'in').trim().toLowerCase(),
          acceptableVariants: Array.isArray(parsed.acceptableVariants) ? parsed.acceptableVariants.map(v => String(v).trim().toLowerCase()) : []
        };
      } else { // multiple_choice
        const opts = Array.isArray(parsed.options) && parsed.options.length >= 4
          ? parsed.options.slice(0, 4)
          : ['managed', 'achieved', 'succeeded', 'could'];
        const corrIdx = typeof parsed.correctIndex === 'number' && parsed.correctIndex >= 0 && parsed.correctIndex < opts.length
          ? parsed.correctIndex
          : 0;
        let promptSentence = parsed.promptSentence || 'Despite the tight deadline, the engineering team ___ to finish the prototype.';
        if (!promptSentence.includes('___')) {
          promptSentence = promptSentence.trim() + ' ___';
        }
        return {
          ...baseResult,
          promptSentence,
          options: opts,
          correctIndex: corrIdx
        };
      }
    } catch (err) {
      console.error(`[GEMINI Micro-Exercise Error para ${resolvedType}]:`, err && err.message ? err.message : err);
      // Fallback seguro 100% en inglés simple según el resolvedType solicitado y polaridad
      const fallbackResult = {
        exerciseId,
        type: resolvedType,
        category,
        contrastPolarity: polarity,
        targetPole,
        contrastiveCapsule: contrastiveCapsule || null
      };

      if (resolvedType === 'spot_the_error') {
        return {
          ...fallbackResult,
          instruction: 'Find and click the segment that contains the error:',
          promptSentence: 'Although he worked very hardly all week, he failed to meet the project deadline.',
          segments: ['Although he worked', 'very hardly all week,', 'he failed to meet', 'the project deadline.'],
          errorSegmentIndex: 1,
          correctedSegment: 'very hard all week,',
          feedbackExplanation: 'Use "hard" to express working with effort. "Hardly" means almost not at all.'
        };
      } else if (resolvedType === 'key_word_transformation') {
        return {
          ...fallbackResult,
          instruction: 'Complete the second sentence using the CAPITAL word so that it has the same meaning:',
          baseSentence: 'The task was so demanding that none of the delegates could finish it.',
          keyWord: 'SUCH',
          targetSentenceTemplate: 'It was ___ that none of the delegates could finish it.',
          idealAnswer: 'such a demanding task',
          acceptableVariants: ['such a demanding assignment', 'such a demanding project'],
          feedbackExplanation: 'Transform "so + adjective" into "such + a/an + adjective + noun" for emphasis.'
        };
      } else if (resolvedType === 'error_correction_input') {
        return {
          ...fallbackResult,
          instruction: 'Find the error in the sentence and write the correction:',
          faultySentence: polarity === 'contrast'
            ? 'She is going to the fitness center every single morning.'
            : 'She has arrived in London two days ago.',
          idealAnswer: polarity === 'contrast'
            ? 'She goes to the fitness center every single morning.'
            : 'She arrived in London two days ago.',
          acceptableVariants: polarity === 'contrast' ? ['goes'] : ['arrived'],
          feedbackExplanation: polarity === 'contrast'
            ? 'Use Present Simple for daily habits, not Present Continuous.'
            : 'Use Past Simple for specific finished time points like "two days ago".'
        };
      } else if (resolvedType === 'sentence_unscramble') {
        return {
          ...fallbackResult,
          instruction: 'Put the blocks in order to form the correct sentence:',
          shuffledChunks: ['to submit', 'before Friday noon', 'reminded the staff', 'the project report', 'the manager'],
          correctSentence: 'The manager reminded the staff to submit the project report before Friday noon.',
          feedbackExplanation: 'Correct word order: Subject + verb ("reminded") + person ("the staff") + to-infinitive ("to submit").'
        };
      } else if (resolvedType === 'open_cloze') {
        return {
          ...fallbackResult,
          instruction: 'Type the single exact word that completes the gap:',
          promptSentence: 'The team succeeded ___ completing the audit ahead of schedule.',
          idealAnswer: 'in',
          acceptableVariants: ['in'],
          feedbackExplanation: 'The verb "succeed" takes the preposition "in" followed by a gerund.'
        };
      } else {
        return {
          ...fallbackResult,
          instruction: 'Choose the best option to complete the sentence:',
          promptSentence: 'Despite the tight deadline, the engineering team ___ to finish the prototype.',
          options: ['managed', 'achieved', 'succeeded', 'could'],
          correctIndex: 0,
          feedbackExplanation: '"Manage to + infinitive" indicates successfully overcoming a difficulty.'
        };
      }
    }
  }
}

module.exports = new GeminiService();
