import { spawnSync } from 'node:child_process';
import { apply } from '../index.js';
import { fileURLToPath } from 'node:url';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PYTHON = process.env.WARDBYTE_PYTHON || 'python';

// The worker needs the pip-installed `wardbyte` core. Without it, registration
// still has to succeed, and the worker-backed checks report SKIP instead of
// failing the suite on a machine that simply has no analysis engine.
const core = spawnSync(PYTHON, ['-c', 'import wardbyte'], { encoding: 'utf8' });
const CORE_AVAILABLE = core.status === 0;

function makeCtx() {
  const registered = [];
  return {
    registered,
    logger: { info: (...a) => console.log('[ctx-log]', ...a) },
    on(ev, fn) { if (ev === 'dispose') this._dispose = fn; },
    tools: {
      register(tool) {
        if (!tool?.name || typeof tool?.execute !== 'function') throw new Error('bad tool def: ' + tool?.name);
        registered.push(tool);
      },
    },
  };
}

const ctx = makeCtx();
apply(ctx, {
  pythonPath: PYTHON,
  workerPath: undefined, // default: packaged worker next to index.js
});

console.log('registered tools:', ctx.registered.length);
if (ctx.registered.length !== 26) {
  console.error('FAIL: expected 26 tools');
  process.exit(1);
}
const byName = new Map(ctx.registered.map(t => [t.name, t]));
for (const tool of ctx.registered) {
  if (!tool.description) {
    console.error('FAIL: tool without description: ' + tool.name);
    process.exit(1);
  }
}
const byName2 = byName;
let failures = 0;
let skipped = 0;
function check(label, cond) {
  if (cond) console.log(`  [PASS] ${label}`);
  else { failures++; console.log(`  [FAIL] ${label}`); }
}
function skip(label) {
  skipped++;
  console.log(`  [SKIP] ${label} (wardbyte core not importable)`);
}

if (!CORE_AVAILABLE) {
  console.log('wardbyte core not importable by ' + PYTHON + '; running registration checks only');
  skip('T3 assemble_code');
  skip('T4 notes_save');
  skip('T5 notes_read');
  skip('T6 notes_delete');
  skip('T7 deleted note gone');
  skip('T9 json_query');
  skip('T8 fs_list');
  console.log(`ALL PASS (${ctx.registered.length} tools registered, ${skipped} skipped)`);
  process.exit(0);
}

async function run(name, args) {
  const tool = byName2.get(name);
  if (!tool) return `BOUNCE: no tool ${name}`;
  try {
    const res = await tool.execute(args ?? {});
    const d = res?.data ?? res;
    return res?.success === false
      ? `ERR ${d?.error?.code ?? d?.code}`
      : `ok: ${JSON.stringify(d)?.slice(0, 140)}`;
  } catch (e) {
    return `THREW: ${e.message?.slice(0, 140)}`;
  }
}

const t1 = await run('assemble_code', { code: 'mov eax, 1\nret', architecture: 'x86-64' });
check(`T3 assemble_code (${t1})`, t1.startsWith('ok:'));
const t2 = await run('notes_save', { name: 'plugin-smoke-test', content: { hello: 'wardbyte' }, approve: true });
check(`T4 notes_save (${t2})`, t2.startsWith('ok:'));
const t3 = await run('notes_read', { name: 'plugin-smoke-test' });
check(`T5 notes_read (${t3})`, t3.startsWith('ok:'));
const t4 = await run('notes_delete', { name: 'plugin-smoke-test', approve: true });
check(`T6 notes_delete (${t4})`, t4.startsWith('ok:'));
const t5 = await run('notes_read', { name: 'plugin-smoke-test' });
check(`T7 deleted note gone (${t5})`, t5.startsWith('ERR FILE_NOT_FOUND'));
const t6 = await run('json_query', { path: ROOT + 'package.json', key: 'name' });
check(`T9 json_query (${t6})`, t6.includes('dsh-wardbyte'));
const t7 = await run('fs_list', { path: ROOT + 'worker' });
check(`T8 fs_list (${t7})`, t7.startsWith('ok:'));

// arm64 regression: keystone/unicorn reject KS_MODE_64 / UC_MODE_64 with the
// ARM64 arch, and a bare 'ret' needs LR pointing at mapped memory. Both used to
// surface as "Invalid mode" / a bogus ANALYSIS_TIMEOUT.
const t8 = await run('assemble_code', { code: 'mov x0, #42\nret', architecture: 'arm64' });
check(`T10 assemble_code arm64 (${t8})`, t8.startsWith('ok:') && t8.includes('400580d2c0035fd6'));
const t9 = await run('emulate_code', { code_hex: '400580d2c0035fd6', architecture: 'arm64' });
check(`T11 emulate_code arm64 (${t9})`, t9.startsWith('ok:'));
// Regression: Unicorn 2.1.4 has no reg_read_all(), so emulate_code used to
// report an empty register map even when instructions executed.
const t10 = await run('emulate_code', { code_hex: 'b801000000', architecture: 'x86-64' });
check(`T12 emulate registers x86-64 (${t10})`, t10.includes('"rax":"0x1"'));
const t11 = await run('emulate_code', { code_hex: '400580d2', architecture: 'arm64' });
check(`T13 emulate registers arm64 (${t11})`, t11.includes('"x0":"0x2a"'));

// Regression: LIEF 1.x dropped binary.architecture and stringifies enums as
// FORMATS.ELF / ARCH.AARCH64, so parse_binary reported enum noise.
const t12 = await run('parse_binary', { path: '/bin/sh' });
check(`T14 parse_binary format/arch (${t12})`, t12.includes('"format":"ELF"') && /"architecture":"(aarch64|x86_64|x86-64)"/.test(t12));

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
