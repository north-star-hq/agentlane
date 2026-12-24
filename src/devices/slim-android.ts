import { shellQuote } from '../registry/format.ts';
import { isFeature, type Feature } from './slim.ts';

interface PackageRow {
  /** What is missing while it is off, as a person testing an app meets it. */
  what: string;
  packages: readonly string[];
  /** The app uses the feature when it asks for one of these permissions, or its `<queries>` name one of these. */
  permissions?: readonly string[];
  queries?: readonly string[];
}

/**
 * The features a slim emulator goes without unless the app uses them or the project keeps them, and the preinstalled apps
 * behind each. Each of these keeps a process alive on an idle emulator. The others, such as Maps, stay on, since one that
 * isn't running costs nothing.
 */
const ANDROID_ROWS = {
  speech: {
    what: 'speech recognition and text to speech',
    packages: ['com.google.android.tts'],
    permissions: ['android.permission.RECORD_AUDIO'],
    queries: ['android.speech.RecognitionService', 'android.intent.action.TTS_SERVICE', 'com.google.android.tts'],
  },
  assistant: {
    what: 'the Google app: Assistant, the voice input screen and web search',
    packages: ['com.google.android.googlequicksearchbox'],
    queries: [
      'android.speech.action.RECOGNIZE_SPEECH',
      'android.intent.action.WEB_SEARCH',
      'android.intent.action.ASSIST',
      'com.google.android.googlequicksearchbox',
    ],
  },
  messages: {
    what: 'the Messages app, which opens sms: links',
    packages: ['com.google.android.apps.messaging'],
    permissions: ['android.permission.SEND_SMS', 'android.permission.READ_SMS', 'android.permission.RECEIVE_SMS'],
    queries: ['sms', 'smsto', 'mms', 'mmsto', 'com.google.android.apps.messaging'],
  },
  calls: {
    what: 'the Phone app, which opens tel: links and shows calls',
    packages: ['com.google.android.dialer'],
    permissions: [
      'android.permission.CALL_PHONE',
      'android.permission.ANSWER_PHONE_CALLS',
      'android.permission.MANAGE_OWN_CALLS',
      'android.permission.READ_CALL_LOG',
    ],
    queries: ['tel', 'android.intent.action.DIAL', 'android.intent.action.CALL', 'com.google.android.dialer'],
  },
  photos: {
    what: 'the Google Photos app, which opens and edits pictures; the photo picker works without it',
    packages: ['com.google.android.apps.photos'],
    queries: ['com.google.android.apps.photos'],
  },
  'text-intelligence': {
    what: 'smart text selection, suggested replies and live captions',
    packages: ['com.google.android.as', 'com.google.android.as.oss'],
  },
} as const satisfies Record<string, PackageRow>;

export type AndroidFeature = keyof typeof ANDROID_ROWS;

export const ANDROID_FEATURES = Object.keys(ANDROID_ROWS) as AndroidFeature[];

export const PACKAGE_ROWS: Readonly<Record<AndroidFeature, PackageRow>> = ANDROID_ROWS;

/** Apps that keep a process alive and that no app under test can call: Settings' search, screen time and safety. */
const UNNEEDED_PACKAGES: readonly string[] = [
  'com.google.android.apps.wellbeing',
  'com.google.android.settings.intelligence',
  'com.google.android.apps.safetyhub',
];

/** Every preinstalled app a slim emulator can go without. The rest are never touched. */
export const SLIMMABLE_PACKAGES: ReadonlySet<string> = new Set([
  ...ANDROID_FEATURES.flatMap(f => PACKAGE_ROWS[f].packages),
  ...UNNEEDED_PACKAGES,
]);

export function isAndroidFeature(name: string): name is AndroidFeature {
  return Object.hasOwn(ANDROID_ROWS, name);
}

export type KeepName = Feature | AndroidFeature;

/** What `simulator.keep` and `claim --keep` hold: features of either platform, since one config serves both. */
export type KeepAny = 'all' | readonly KeepName[];

export function isKeepName(name: string): name is KeepName {
  return isFeature(name) || isAndroidFeature(name);
}

export interface PackageUse {
  feature: AndroidFeature;
  /** What the installed app declares that shows it: a permission, or a name in its `<queries>`. */
  sign: string;
}

/** What `dumpsys package` lists that an installed app declares. */
export interface AppDeclares {
  permissions: ReadonlySet<string>;
  /** The packages, intent actions and link schemes in its `<queries>`. */
  queries: ReadonlySet<string>;
}

export function parseAppDeclares(dumpsys: string): AppDeclares {
  const block = /^( *)requested permissions:\r?\n((?:\1 +\S.*(?:\r?\n|$))*)/m.exec(dumpsys)?.[2] ?? '';
  const packages = /\bqueriesPackages=\[([^\]]*)\]/.exec(dumpsys)?.[1] ?? '';
  const intents = /\bqueriesIntents=\[(.*)\]\s*$/m.exec(dumpsys)?.[1] ?? '';
  return {
    permissions: new Set([...block.matchAll(/^\s*([\w.]+)/gm)].flatMap(([, name]) => name ?? [])),
    queries: new Set([
      ...packages.split(',').flatMap(name => (name.trim() === '' ? [] : [name.trim()])),
      ...[...intents.matchAll(/\b(?:act=([\w.]+)|dat=([\w.+-]+):)/g)].flatMap(([, action, scheme]) => action ?? scheme ?? []),
    ]),
  };
}

/** The features an installed app uses, each with what shows it. */
export function usedPackages(declares: AppDeclares): PackageUse[] {
  return ANDROID_FEATURES.flatMap((feature): PackageUse[] => {
    const { permissions = [], queries = [] } = PACKAGE_ROWS[feature];
    const sign =
      permissions.find(p => declares.permissions.has(p))?.replace('android.permission.', '') ??
      queries.find(q => declares.queries.has(q));
    return sign === undefined ? [] : [{ feature, sign }];
  });
}

/** Which preinstalled apps a lane's emulator goes without. */
export interface EmulatorPlan {
  off: ReadonlySet<string>;
  /** The features that leaves out. */
  without: readonly AndroidFeature[];
  uses: readonly PackageUse[];
  /** Why every app stays on and the emulator keeps its own memory; null when it is a slim one. */
  full: 'kept' | 'host' | null;
}

/** Plans an emulator for an app that uses `uses`, in a project that keeps `keep`, on a machine that runs them slim or not. */
export function planEmulator(keep: KeepAny, uses: readonly PackageUse[], slims: boolean): EmulatorPlan {
  if (keep === 'all' || !slims) return { off: new Set(), without: [], uses, full: keep === 'all' ? 'kept' : 'host' };
  const wanted = new Set<string>([...keep, ...uses.map(u => u.feature)]);
  const without = ANDROID_FEATURES.filter(f => !wanted.has(f));
  const off = new Set<string>([...UNNEEDED_PACKAGES, ...without.flatMap(f => PACKAGE_ROWS[f].packages)]);
  return { off, without, uses, full: null };
}

/** The features an emulator with `off` turned off goes without. */
export function androidFeaturesOff(off: readonly string[]): AndroidFeature[] {
  return ANDROID_FEATURES.filter(f => PACKAGE_ROWS[f].packages.some(p => off.includes(p)));
}

/** Those of them the plan keeps on. */
export function featuresMissing(plan: EmulatorPlan, off: readonly string[]): AndroidFeature[] {
  return androidFeaturesOff(off).filter(f => !plan.without.includes(f));
}

/**
 * The device's command that turns packages off and on, all at once, then lists those that are off: `pm` exits 0 for a
 * package it couldn't switch, and one after another ten take several seconds on a busy Mac.
 */
export function switchCommand(off: readonly string[], on: readonly string[]): string {
  const switches = [
    ...off.map(pkg => `pm disable-user --user 0 ${shellQuote(pkg)} &`),
    ...on.map(pkg => `pm enable --user 0 ${shellQuote(pkg)} &`),
  ];
  return [...switches, 'wait; pm list packages -d'].join(' ');
}

/**
 * The device's command that turns packages on and has them on at a cold boot from now. Android saves what `pm enable`
 * changes 10 seconds later, and an emulator stopped before that loses it; `pm install-existing` saves everything at once.
 */
export function turnOnAndSaveCommand(on: readonly string[]): string {
  const written = UNNEEDED_PACKAGES.find(pkg => on.includes(pkg)) ?? on[0] ?? '';
  const user = `--user 0 ${shellQuote(written)}`;
  return `${switchCommand([], on)}; pm uninstall -k ${user}; pm install-existing ${user}`;
}
