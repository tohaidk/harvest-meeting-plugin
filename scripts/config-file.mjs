// ~/.harvest/config.json, written by harvest-register.mjs or by hand.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const CONFIG_FILE = join(homedir(), '.harvest', 'config.json');

/** { config } ({} when there is no file), or { config: {}, error } for a file that cannot be read or is no JSON object. */
export function readConfig() {
  let bytes;
  try { bytes = readFileSync(CONFIG_FILE); } catch (error) { return { config: {}, ...(error.code === 'ENOENT' ? {} : { error: `cannot be read (${error.code})` }) }; }
  // Windows PowerShell and Notepad write UTF-16 or a UTF-8 BOM; JSON in UTF-8 has no zero byte.
  const text = bytes.toString(bytes.includes(0) ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
  if (!text.trim()) return { config: {} };
  try {
    const config = JSON.parse(text);
    if (config && typeof config === 'object' && !Array.isArray(config)) return { config };
  } catch { /* below; the parser's own message would quote the key */ }
  return { config: {}, error: 'is not valid JSON' };
}
