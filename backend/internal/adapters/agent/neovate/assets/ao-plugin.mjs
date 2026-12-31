// agent-orchestrator: managed neovate plugin
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const config = __AO_CONFIG__;
const launchID = process.env.AO_RUNTIME_LAUNCH_ID || '';
const args = process.argv.slice(2);
const optionArgs = args.slice(0, args.indexOf('--') < 0 ? args.length : args.indexOf('--'));
const resumeIndex = optionArgs.indexOf('--resume');
const resumedID = resumeIndex < 0 ? '' : optionArgs[resumeIndex + 1];
let mainID = resumedID;
let pendingAcceptance;
let initialAccepted = false;
let modelSeeded = false;
let announced = false;
let invoked = false;

// Subagents call the same prompt hooks with agent- IDs. A new top-level ID means /clear or /resume.
const isTopLevel = sessionId => !sessionId.startsWith('agent-');

function readEntries(transcript) {
  try {
    return fs.readFileSync(transcript, 'utf8').split('\n').filter(x => x.trim()).map(x => JSON.parse(x));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function checkRestore(context, checkPermissions = false) {
  if (!resumedID) return;
  const marker = JSON.parse(fs.readFileSync(config.marker, 'utf8'));
  const transcript = context.paths.getSessionLogPath(resumedID);
  if (marker.nativeID !== resumedID || marker.workspace !== config.workspace || marker.transcript !== transcript) {
    throw new Error('AO: Neovate native session/workspace mismatch');
  }
  const entries = readEntries(transcript);
  if (checkPermissions) {
    const saved = entries.find(entry => entry.type === 'config')?.config;
    const requested = context.config.approvalMode;
    if (saved && requested !== 'yolo') {
      if (saved.approvalMode === 'yolo') throw new Error('AO: Neovate saved yolo approval exceeds the requested permission mode');
      if (saved.approvalTools?.length) throw new Error('AO: Neovate saved tool approvals exceed the requested permission mode');
      if (requested === 'default' && saved.approvalMode === 'autoEdit') throw new Error('AO: Neovate saved autoEdit exceeds default permissions');
    }
  }
  const messages = entries.filter(x => x.type === 'message');
  if (!messages.some(x => x.role === 'user') || messages.some(x => x.sessionId !== resumedID || !x.uuid || !['system', 'user', 'assistant', 'tool'].includes(x.role) || !(typeof x.content === 'string' || Array.isArray(x.content)))) {
    throw new Error('AO: Neovate native history is missing or corrupt');
  }
}

function send(event, nativeID, extra = {}) {
  try {
    spawnSync('ao', ['hooks', 'neovate', event], {
      input: JSON.stringify({session_id: nativeID, launch_id: launchID, ...extra}) + '\n',
      cwd: config.workspace, env: process.env, timeout: 5000, windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
  } catch { /* Reporting must not break provider work. */ }
}

function report(event, nativeID, extra = {}) {
  if (nativeID && nativeID === mainID) send(event, nativeID, extra);
}

// Neovate runs initialized hooks before its composer can submit.
function announceWhenInputIsLive() {
  const {stdin} = process;
  const timer = setInterval(() => {
    if (stdin.isTTY && !(stdin.isRaw && stdin.listenerCount('readable') > 0)) return;
    clearInterval(timer);
    if (!invoked) send('session-start', mainID || undefined);
  }, 25);
  timer.unref();
}

function protectRequestLogs({paths}) {
  if (process.platform === 'win32') return;
  try {
    const dir = path.join(paths.globalProjectDir, 'requests');
    fs.mkdirSync(paths.globalProjectDir, {recursive: true});
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.chmodSync(dir, 0o700);
  } catch { /* Log privacy must not break provider work. */ }
}

// The native userPrompt hook precedes context construction and JSONL append.
// Its next provider-resolution hook occurs after the user row is durable.
// Confirm that row before reporting semantic acceptance or binding its ID.
function confirmAcceptance(context) {
  if (!pendingAcceptance || path.resolve(context.cwd) !== config.workspace) return;
  const {sessionId, prompt, transcript, previousIDs} = pendingAcceptance;
  const message = readEntries(transcript).find(entry => entry.type === 'message' && entry.role === 'user' && entry.sessionId === sessionId && entry.uuid && !previousIDs.has(entry.uuid) && (
    entry.content === prompt || (Array.isArray(entry.content) && entry.content.some(part => part.type === 'text' && part.text === prompt))
  ));
  if (!message) return;
  const marker = {nativeID: sessionId, workspace: config.workspace, transcript};
  fs.writeFileSync(config.marker + '.tmp', JSON.stringify(marker), {mode: 0o600});
  fs.renameSync(config.marker + '.tmp', config.marker);
  pendingAcceptance = undefined;
  initialAccepted = true;
  report('user-prompt-submit', sessionId, {prompt, transcript_path: transcript, native_message_id: message.uuid});
}

export default {
  name: 'ao-neovate',
  enforce: 'post',
  // Seed AO's model on the first context only. Native /model rebuilds the
  // context after saving its choice, which must not be overridden again.
  config() {
    if (modelSeeded || !config.model || path.resolve(this.cwd) !== config.workspace) return {};
    modelSeeded = true;
    return {model: config.model};
  },
  initialized() {
    if (path.resolve(this.cwd) !== config.workspace) return;
    checkRestore(this, !initialAccepted);
    if (announced) return;
    announced = true;
    announceWhenInputIsLive();
  },
  systemPrompt(defaults, {sessionId}) {
    if (path.resolve(this.cwd) !== config.workspace || !isTopLevel(sessionId)) return defaults;
    mainID = sessionId;
    return config.prompt ? defaults + '\n\n' + config.prompt : defaults;
  },
  userPrompt(prompt, {sessionId}) {
    if (path.resolve(this.cwd) !== config.workspace) return prompt;
    invoked = true;
    protectRequestLogs(this);
    if (!isTopLevel(sessionId)) return prompt;
    mainID = sessionId;
    checkRestore(this, !initialAccepted);
    const transcript = this.paths.getSessionLogPath(sessionId);
    const entries = readEntries(transcript);
    const sessionModel = entries.find(entry => entry.type === 'config')?.config?.model;
    if (!(this.argvConfig.model || sessionModel || this.config.model)) {
      throw new Error('AO: Neovate model configuration is required; use native /login and /model before spawning');
    }
    pendingAcceptance = {sessionId, prompt, transcript, previousIDs: new Set(entries.map(entry => entry.uuid).filter(Boolean))};
    return prompt;
  },
  provider(providers) { confirmAcceptance(this); return providers; },
  toolUse(tool, {sessionId}) { report('active', sessionId); return tool; },
  toolResult(result, {sessionId}) { report('active', sessionId); return result; },
  stop({sessionId}) { report('stop', sessionId); },
};
