// Structured JSON logger. Never pass secrets, signatures or bodies to it.
export function log(level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ level, msg, ts: new Date().toISOString(), ...fields }));
}
