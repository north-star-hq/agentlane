import fs from 'node:fs';
import path from 'node:path';
import { realServiceSystem } from '../services/system.ts';
import { FACTS_FILE, JUDGEMENT_SUFFIX, judgeReport, REPORT_SUFFIX, type LaneFacts, type PlaywrightReport } from './playwright.ts';

/** Judges the report file it is given beside the lane's facts, for the reporter, which waits for it: `node playwright-judge.js <report>`. */
const file = process.argv[2] ?? '';
const facts = JSON.parse(fs.readFileSync(path.join(path.dirname(file), FACTS_FILE), 'utf8')) as LaneFacts;
const report = JSON.parse(fs.readFileSync(file, 'utf8')) as PlaywrightReport;
const judgement = JSON.stringify(await judgeReport(realServiceSystem, facts, report));
fs.writeFileSync(file.replace(REPORT_SUFFIX, JUDGEMENT_SUFFIX), judgement, { mode: 0o600 });
process.stdout.write(judgement);
