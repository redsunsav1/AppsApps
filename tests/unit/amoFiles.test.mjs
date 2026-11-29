import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Проверяем функции монолита без запуска HTTP-сервера, БД и ботов.
const source = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
const uploadCode = source.slice(source.indexOf('function safeAmoFileName('), source.indexOf('async function addAmoCRMLeadNote('));
const attachCode = source.slice(source.indexOf('async function attachNoteToAmoCRM('), source.indexOf('// API: СОБЫТИЯ'));
const file = { originalname: 'test.jpg', mimetype: 'image/jpeg', buffer: Buffer.from('abcdef') };
const calls = [];
const alerts = [];
let mode = 'ok';
const context = vm.createContext({
  process: { env: { AMOCRM_SUBDOMAIN: 'test', AMOCRM_TOKEN: 'test-token', AMOCRM_DRIVE_URL: 'https://drive.example' } },
  DOCUMENT_UPLOAD_ENABLED: true, URL, console: { log() {}, warn() {}, error() {} },
  amocrmDriveUrlCache: null,
  readJsonResponse: async r => r.data,
  fetchWithTimeout: async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/sessions')) return mode === 'forbidden'
      ? { ok: false, status: 403, data: { detail: 'private-response' } }
      : { ok: true, data: { upload_url: '/part1', max_part_size: 3 } };
    return { ok: true, data: url.endsWith('/part1')
      ? (mode === 'missing-next' ? {} : { next_url: '/part2' })
      : { uuid: 'uploaded', version_uuid: 'version' } };
  },
  addAmoCRMLeadNote: async (id, note) => {
    calls.push({ id, note });
    if (note.note_type === 'common') throw new Error('text note unavailable');
  },
  bindFilesToAmoCRMLead: async (id, files) => calls.push({ boundTo: id, files }),
  alertAmoCRMFilesLost: (...args) => alerts.push(args),
});
vm.runInContext(uploadCode + '\n' + attachCode, context);

const uploaded = await context.uploadFileToAmoCRM(file);
assert.equal(uploaded.uuid, 'uploaded');
assert.equal(Buffer.concat(calls.filter(c => c.options?.body instanceof Buffer).map(c => c.options.body)).toString(), 'abcdef');
mode = 'missing-next';
await assert.rejects(context.uploadFileToAmoCRM(file), /следующей части/);
mode = 'forbidden';
await assert.rejects(context.uploadFileToAmoCRM(file), e => /Доступ к файлам/.test(e.message) && !e.message.includes('private-response'));
mode = 'ok';
calls.length = 0;
await context.attachNoteToAmoCRM(123, 'booking', [file]);
assert.ok(calls.some(c => c.boundTo === 123 && c.files[0].uuid === 'uploaded'));
assert.ok(calls.some(c => c.note?.note_type === 'attachment' && c.id === 123));
assert.equal(alerts.length, 1);
console.log('✅ amoCRM: загрузка по частям, ошибка прав и доставка фото при сбое текста');
