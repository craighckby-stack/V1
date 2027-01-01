import { resolveTargetToken } from '../src/lib/pipeline/target/target-store';
import { execSync } from 'node:child_process';
function gh(p: string): string {
  return execSync(`curl -s -H "Authorization: Bearer ${process.env.GH_TOKEN_PROXY}" 'https://api.github.com/repos/craighckby-stack/V1/${p}'`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
async function main(): Promise<void> {
  const t = await resolveTargetToken();
  if (!t) { console.log('NO_TOKEN'); process.exit(1); }
  process.env.GH_TOKEN_PROXY = t;
  const shas = ['ebb398c34', '23206a66e', '99ac403b6', '9d994e1e8', '37683862d'];
  for (const sha of shas) {
    try {
      const cr = JSON.parse(gh(`commits/${sha}/check-runs?per_page=20`));
      const wf = (cr.check_runs ?? []).filter((c: { name: string }) => c.name.includes('Workers'));
      if (wf.length === 0) { console.log(`${sha}: no Workers check`); continue; }
      for (const c of wf) console.log(`${sha}: ${c.name} | ${c.conclusion} | completed=${c.completed_at}`);
    } catch (e) { console.log(`${sha}: query failed ${(e as Error).message}`); }
  }
}
void main();
