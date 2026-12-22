const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[(process.env.SHUNTER_LOG || '').toLowerCase()] ?? LEVELS.info;

function emit(level, msg, fields) {
  if (LEVELS[level] < threshold) return;
  const record = { t: new Date().toISOString(), level, msg, ...fields };
  let line;
  try {
    line = JSON.stringify(record);
  } catch {
    line = JSON.stringify({ t: record.t, level, msg });
  }
  process.stdout.write(line + '\n');
}

export const log = {
  debug: (msg, fields) => emit('debug', msg, fields),
  info: (msg, fields) => emit('info', msg, fields),
  warn: (msg, fields) => emit('warn', msg, fields),
  error: (msg, fields) => emit('error', msg, fields)
};
