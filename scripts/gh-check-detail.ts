import { resolveTargetToken } from '../src/lib/pipeline/target/target-store';
import { execSync } from 'node:child_process';
function gh(p: string): string {
  return execSync(`curl -s -H "Authorization: Bearer ${process.env.GH_TOKEN_PROXY}" 'https://api.github.com/repos/craighckby-stack/V1/${p}'`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
async function main(): Promise<void> {
  const t = await resolveTargetToken();
  if (!t) { console.log('NO_TOKEN'); process.exit(1); }
  process.env.GH_TOKEN_PROXY = t;
  const cr = JSON.parse(gh('commits/ebb398c34/check-runs?check_name=Workers%20Builds:%20v1&per_page=5'));
  for (const c of cr.check_runs ?? []) {
    console.log('id:', c.id);
    console.log('name:', c.name, '| app:', c.app?.slug, '| conclusion:', c.conclusion);
    console.log('details_url:', c.details_url);
    console.log('started:', c.started_at, '| completed:', c.completed_at);
    console.log('title:', c.output?.title);
    console.log('summary:', (c.output?.summary ?? '').slice(0, 600));
    console.log('text:', (c.output?.text ?? '').slice(0, 600));
  }
}
void main();
