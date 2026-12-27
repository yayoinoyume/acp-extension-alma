const HOST_WRAPPER_TAGS = new Set([
  'lody-context',
  'lody_context',
  'context',
  'project_context',
  'project-context',
  'environment',
  'environment_context',
  'instructions',
  'attachments',
  'system',
  'system-reminder',
  'system_reminder',
  'notice',
]);
const HOST_NOTICE_PREFIX = /^\[(?:thread notice|background update posted in this thread while idle|context|earlier turns omitted|resource_link|resource uri)[^\]]*\]\s*/i;
const HOST_DOC_HEADING = /^#+\s+[^\n]*\.(?:md|markdown)\s*$/i;
const COMMAND_ONLY = /^\/[a-z0-9_-]+(?:\s+[^\s]+)*$/i;
const LIST_MARKER = /^(?:[>#]+\s*)+/;
const SENTENCE_END = /[\u3002\uff01\uff1f\uff1b!?;]/;

function dropWrapper(text) {
  const open = /^<([a-z][a-z0-9_-]*)>/i.exec(text);
  if (!open) return null;
  const tag = open[1].toLowerCase();
  if (!HOST_WRAPPER_TAGS.has(tag)) return null;
  const close = '</' + open[1] + '>';
  const end = text.toLowerCase().indexOf(close.toLowerCase(), open[0].length);
  if (end === -1) return null;
  return text.slice(end + close.length);
}

export function stripHostWrappers(text) {
  if (typeof text !== 'string') return '';
  let rest = text.replace(/\r\n?/g, '\n').replace(/^\s+/, '');
  for (;;) {
    const withoutWrapper = dropWrapper(rest);
    if (withoutWrapper !== null) {
      rest = withoutWrapper.replace(/^\s+/, '');
      continue;
    }
    const notice = HOST_NOTICE_PREFIX.exec(rest);
    if (notice) {
      rest = rest.slice(notice[0].length).replace(/^\s+/, '');
      continue;
    }
    break;
  }
  const lines = rest.split('\n');
  while (lines.length > 0 && HOST_DOC_HEADING.test(lines[0].trim())) lines.shift();
  return lines.join('\n').replace(/^\s+/, '');
}

function tidy(line) {
  return line
    .replace(LIST_MARKER, '')
    .replace(/^[*+-]\s+/, '')
    .replace(/["'\u201c\u300c\u3010]([^"'\u201d\u300d\u3011]{1,400})["'\u201d\u300d\u3011]/, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function shorten(text, max) {
  if (text.length <= max) return text;
  const slice = text.slice(0, max - 1).replace(/\s+$/, '');
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor((max - 1) * 0.6) ? slice.slice(0, lastSpace) : slice;
  return (cut.replace(/\s+$/, '') || slice) + '\u2026';
}

export function distillTitle(raw, max = 50) {
  const body = stripHostWrappers(typeof raw === 'string' ? raw : '');
  const firstLine = body.split('\n').find((line) => line.trim()) || '';
  const line = tidy(firstLine);
  if (!line || COMMAND_ONLY.test(line)) return '';
  const head = line.split(SENTENCE_END)[0].trim();
  if (head.length >= 8) return shorten(head, max);
  const dot = line.indexOf('. ');
  if (dot >= 8) return shorten(line.slice(0, dot), max);
  return shorten(line, max);
}

export function shouldForwardTitleUpdate(update, locked) {
  if (!locked) return true;
  if (!update || typeof update !== 'object') return true;
  if (update.sessionUpdate !== 'session_info_update') return true;
  const source = update._meta && update._meta.lody && update._meta.lody.titleSource;
  return source === 'explicit';
}
