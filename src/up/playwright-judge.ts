import fs from 'node:fs';
import path from 'node:path';
import { realServiceSystem } from '../services/system.ts';
import { judgeAddress } from './right-code.ts';
import { FACTS_FILE, JUDGEMENT_SUFFIX, judgeReport, REPORT_SUFFIX, type LaneFacts, type PlaywrightReport } from './playwright.ts';

/**
 * Judges the report file it is given beside the lane's facts, for the reporter, which waits for it:
 * `node playwright-judge.js <report>`. With an address after the report, it says whose code answers there.
 */
const [, , file = '', address] = process.argv;
const lane = JSON.parse(fs.readFileSync(path.join(path.dirname(file), FACTS_FILE), 'utf8')) as LaneFacts;
const facts = { ...lane, runner: process.ppid };
if (address !== undefined) process.stdout.write(JSON.stringify(await judgeAddress(realServiceSystem, facts, address)));
else {
  const report = JSON.parse(fs.readFileSync(file, 'utf8')) as PlaywrightReport;
  const judgement = await judgeReport(realServiceSystem, facts, report);
  const text = JSON.stringify(judgement);
  if (report.phase !== 'config' || judgement.stop)
    fs.writeFileSync(file.replace(REPORT_SUFFIX, JUDGEMENT_SUFFIX), text, { mode: 0o600 });
  process.stdout.write(text);
}
