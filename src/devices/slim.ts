import { DEVICE_MEMORY_MB } from '../registry/config.ts';
import type { AppFacts } from './app-facts.ts';

interface FeatureRow {
  /** What is missing while it is off, as a person testing an app meets it. */
  what: string;
  services: readonly string[];
  /** The app uses the feature when it has one of these entitlements, links one of these frameworks, or has one of these Info.plist keys or files. */
  entitlements?: readonly string[];
  frameworks?: readonly string[];
  infoKeys?: readonly string[];
  files?: readonly string[];
  /** What it adds to a simulator's memory, for one that adds more than FEATURE_MEMORY_MB. */
  memoryMb?: number;
}

/** What fetches the speech, voice and language models a simulator starts without. */
const SYSTEM_MODELS = ['com.apple.assetsubscriptiond', 'com.apple.mobileassetd'] as const;

const APPLE_ACCOUNT = ['com.apple.akd', 'com.apple.appleaccountd', 'com.apple.appleidsetupd'] as const;

/**
 * The features a slim simulator goes without unless the app uses them or the project keeps them, and the launchd
 * services behind each. The services, here and in UNNEEDED, are from simslim's list (see NOTICE).
 */
const FEATURE_ROWS = {
  push: {
    what: 'a push token for the app, and pushes sent through Apple',
    services: ['com.apple.apsd'],
    entitlements: ['aps-environment'],
  },
  icloud: {
    what: 'CloudKit, iCloud Drive and the iCloud key-value store',
    services: [
      ...APPLE_ACCOUNT,
      'com.apple.bird',
      'com.apple.cdpd',
      'com.apple.ckdiscretionaryd',
      'com.apple.cloudd',
      'com.apple.protectedcloudstorage.protectedcloudkeysyncing',
      'com.apple.SecureBackupDaemon',
      'com.apple.sosd',
      'com.apple.syncdefaultsd',
      'com.apple.TrustedPeersHelper',
    ],
    entitlements: [
      'com.apple.developer.icloud-container-identifiers',
      'com.apple.developer.icloud-services',
      'com.apple.developer.ubiquity-container-identifiers',
      'com.apple.developer.ubiquity-kvstore-identifier',
    ],
  },
  'sign-in-with-apple': {
    what: 'Sign in with Apple, and signing in to an Apple Account in Settings',
    services: APPLE_ACCOUNT,
    entitlements: ['com.apple.developer.applesignin'],
  },
  purchases: {
    what: 'in-app purchases, Apple Pay, Wallet and ID checks',
    services: [
      'com.apple.amsaccountsd',
      'com.apple.amsengagementd',
      'com.apple.amsondevicestoraged',
      'com.apple.appstorecomponentsd',
      'com.apple.appstored',
      'com.apple.askpermissiond',
      'com.apple.coreidvd',
      'com.apple.financed',
      'com.apple.itunesstored',
      'com.apple.merchantd',
      'com.apple.passd',
      'com.apple.storekitd',
    ],
    entitlements: [
      'com.apple.developer.in-app-payments',
      'com.apple.developer.pass-type-identifiers',
      'com.apple.developer.in-app-identity-presentment',
    ],
    frameworks: ['StoreKit', 'PassKit', 'FinanceKit'],
  },
  'on-demand-resources': {
    what: 'On-Demand Resources, the tagged ones an app fetches as it runs',
    services: ['com.apple.appstored'],
    files: ['OnDemandResources.plist'],
  },
  contacts: {
    what: 'reading and changing contacts',
    services: ['com.apple.contactsd'],
    frameworks: ['Contacts', 'ContactsUI'],
  },
  calendar: {
    what: 'calendars and reminders',
    services: ['com.apple.calaccessd', 'com.apple.remindd'],
    frameworks: ['EventKit', 'EventKitUI'],
  },
  health: {
    what: 'HealthKit data and workouts',
    services: [
      'com.apple.fitcore',
      'com.apple.fitcore.session',
      'com.apple.healthappd',
      'com.apple.healthcontentd',
      'com.apple.healthd',
      'com.apple.healtheventsd',
      'com.apple.healthrecordsd',
    ],
    entitlements: ['com.apple.developer.healthkit'],
  },
  homekit: {
    what: 'HomeKit accessories',
    services: ['com.apple.homed', 'com.apple.homeeventsd'],
    entitlements: ['com.apple.developer.homekit'],
  },
  calls: {
    what: 'CallKit calls',
    services: ['com.apple.telephonyutilities.callservicesd'],
    frameworks: ['CallKit', 'LiveCommunicationKit'],
  },
  messages: {
    what: 'iMessage and iMessage apps',
    services: [
      'com.apple.identityservicesd',
      'com.apple.ids_simd',
      'com.apple.imcore.imtransferagent',
      'com.apple.imdpersistence.IMDPersistenceAgent',
    ],
    frameworks: ['Messages'],
  },
  siri: {
    what: 'Siri and speech recognition',
    services: [
      ...SYSTEM_MODELS,
      'com.apple.assistant_cdmd',
      'com.apple.assistant_service',
      'com.apple.corespeechd',
      'com.apple.siri.context.service',
      'com.apple.siriinferenced',
      'com.apple.siriknowledged',
    ],
    entitlements: ['com.apple.developer.siri'],
    frameworks: ['Speech'],
  },
  shortcuts: {
    what: 'Shortcuts and App Intents',
    services: ['com.apple.linkd', 'com.apple.siriactionsd'],
    frameworks: ['AppIntents', 'Intents', 'IntentsUI'],
  },
  widgets: {
    what: 'widgets, Live Activities and the wallpaper',
    services: ['com.apple.PosterBoard', 'com.apple.chronod', 'com.apple.linkd', 'com.apple.liveactivitiesd', 'com.apple.navd'],
    frameworks: ['WidgetKit', 'ActivityKit'],
    memoryMb: 700,
  },
  search: {
    what: 'Spotlight search, and Recents in the file picker',
    services: [
      'com.apple.corespotlightservice',
      'com.apple.searchd',
      'com.apple.searchtoold',
      'com.apple.spotlightknowledged',
      'com.apple.spotlightknowledged.updater',
    ],
    frameworks: ['CoreSpotlight'],
  },
  'photo-analysis': {
    what: 'people, scenes and text found in photos',
    services: [
      'com.apple.mediaanalysisd',
      'com.apple.mediaanalysisd.service',
      'com.apple.photoanalysisd',
      'com.apple.photosface',
    ],
    frameworks: ['VisionKit'],
  },
  music: {
    what: 'the music library and MusicKit',
    services: ['com.apple.itunescloudd', 'com.apple.medialibraryd', 'com.apple.musicd', 'com.apple.videosubscriptionsd'],
    frameworks: ['MusicKit', 'VideoSubscriberAccount'],
    infoKeys: ['NSAppleMusicUsageDescription'],
  },
  weather: {
    what: 'WeatherKit',
    services: ['com.apple.weatherd'],
    entitlements: ['com.apple.developer.weatherkit'],
  },
  'game-center': {
    what: 'signing in to Game Center',
    services: [
      ...APPLE_ACCOUNT,
      'com.apple.amsaccountsd',
      'com.apple.appstored',
      'com.apple.cloudd',
      'com.apple.identityservicesd',
    ],
    entitlements: ['com.apple.developer.game-center'],
    frameworks: ['GameKit'],
  },
  games: {
    what: 'game controllers and saved games',
    services: ['com.apple.GameController.gamecontrollerd', 'com.apple.gamesaved'],
    frameworks: ['GameController', 'GameSave'],
  },
  'app-clips': {
    what: 'App Clips',
    services: ['com.apple.ClipServices.clipserviced'],
    entitlements: [
      'com.apple.developer.associated-appclip-app-identifiers',
      'com.apple.developer.on-demand-install-capable',
      'com.apple.developer.parent-application-identifiers',
    ],
  },
  'screen-time': {
    what: 'Screen Time and Family Controls',
    services: [
      'com.apple.FamilyControlsAgent',
      'com.apple.ScreenTimeAgent',
      'com.apple.ScreenTimeSettingsAgent',
      'com.apple.UsageTrackingAgent',
    ],
    frameworks: ['DeviceActivity', 'FamilyControls', 'ManagedSettings', 'ScreenTime'],
  },
  'age-range': {
    what: 'the age range an Apple Account shares, and asking a parent for permission',
    services: [...APPLE_ACCOUNT, 'com.apple.asktod', 'com.apple.familycircled'],
    entitlements: ['com.apple.developer.declared-age-range'],
    frameworks: ['DeclaredAgeRange', 'PermissionKit'],
  },
  carplay: {
    what: 'CarPlay',
    services: ['com.apple.carkitd'],
    frameworks: ['CarPlay'],
  },
  watch: {
    what: 'messages between the app and its Apple Watch app',
    services: ['com.apple.companiond', 'com.apple.wcd'],
    frameworks: ['WatchConnectivity'],
  },
  'system-downloads': {
    what: 'fonts, voices and dictionaries the system downloads when asked for',
    services: [...SYSTEM_MODELS, 'com.apple.accessibility.axassetsd'],
  },
  'apple-intelligence': {
    what: 'the on-device language model and other Apple Intelligence features',
    services: [
      ...SYSTEM_MODELS,
      'com.apple.generativeexperiencesd',
      'com.apple.intelligencecontextd',
      'com.apple.intelligenceflowd',
      'com.apple.intelligenceplatformd',
      'com.apple.intelligencetasksd',
      'com.apple.knowledgeconstructiond',
      'com.apple.mlhostd',
      'com.apple.mlruntimed',
      'com.apple.modelcatalogd',
      'com.apple.modelmanagerd',
      'com.apple.naturallanguaged',
      'com.apple.textunderstandingd',
    ],
    frameworks: ['FoundationModels', 'ImagePlayground'],
  },
  'ad-attribution': {
    what: 'ad attribution tokens and postbacks',
    services: ['com.apple.ap.adprivacyd', 'com.apple.ap.promotedcontentd', 'com.apple.webkit.adattributiond'],
    frameworks: ['AdServices', 'AdAttributionKit'],
  },
} satisfies Record<string, FeatureRow>;

export type Feature = keyof typeof FEATURE_ROWS;

/** What each feature is for, the services behind it and the signs that an app uses it. */
export const ROWS: Readonly<Record<Feature, FeatureRow>> = FEATURE_ROWS;

export const FEATURES = Object.keys(FEATURE_ROWS) as Feature[];

/** Services that run in every stock simulator, or start in it now and then, and that no app being tested asks for. */
const UNNEEDED = [
  'com.apple.activityawardsd',
  'com.apple.activitysharingd',
  'com.apple.announced',
  'com.apple.appleaccounttransparencyd',
  'com.apple.avatarsd',
  'com.apple.businessservicesd',
  'com.apple.cloudphotod',
  'com.apple.cloudsettingssyncagent',
  'com.apple.communicationtrustd',
  'com.apple.contacts.postersyncd',
  'com.apple.countryd',
  'com.apple.dataaccess.dataaccessd',
  'com.apple.deviceaccessd',
  'com.apple.diagnosticextensionsd',
  'com.apple.email.maild',
  'com.apple.exchangesyncd',
  'com.apple.facetimemessagestored',
  'com.apple.familynotification',
  'com.apple.feedbackd',
  'com.apple.findmy.findmylocated',
  'com.apple.finhealthd',
  'com.apple.fitnesscoachingd',
  'com.apple.fitnessintelligenced',
  'com.apple.followupd',
  'com.apple.geoanalyticsd',
  'com.apple.icloudmailagent',
  'com.apple.icloudsubscriptionoptimizerd',
  'com.apple.imautomatichistorydeletionagent',
  'com.apple.ind',
  'com.apple.jetpackassetd',
  'com.apple.managedassetsd',
  'com.apple.managedconfiguration.passcodenagd',
  'com.apple.maps.destinationd',
  'com.apple.Maps.geocorrectiond',
  'com.apple.Maps.mapspushd',
  'com.apple.Maps.mapssyncd',
  'com.apple.mediastream.mstreamd',
  'com.apple.newsd',
  'com.apple.parsec-fbf',
  'com.apple.parsecd',
  'com.apple.peopled',
  'com.apple.proactiveeventtrackerd',
  'com.apple.purplebuddy.budd',
  'com.apple.rapportd',
  'com.apple.RemoteManagementAgent',
  'com.apple.remotemanagementd',
  'com.apple.replicatord',
  'com.apple.rtcreportingd',
  'com.apple.Safari.passwordbreachd',
  'com.apple.SafariBookmarksSyncAgent',
  'com.apple.securityuploadd',
  'com.apple.siri.acousticsignature',
  'com.apple.sirittsd',
  'com.apple.speechmodeltrainingd',
  'com.apple.StatusKitAgent',
  'com.apple.storagedatad',
  'com.apple.suggestd',
  'com.apple.tipsd',
  'com.apple.triald',
  'com.apple.tvremoted',
  'com.apple.voicebankingd',
  'com.apple.voiced',
] as const;

/** Every service a slim simulator can go without. The rest are never touched: some of them stop a simulator from booting. */
export const SLIMMABLE: ReadonlySet<string> = new Set([...FEATURES.flatMap(f => ROWS[f].services), ...UNNEEDED]);

/** The features the project keeps on whatever the app uses; `all` for a simulator with every service on. */
export type Keep = 'all' | readonly Feature[];

export interface FeatureUse {
  feature: Feature;
  /** What in the built app shows it: an entitlement, a framework it links, an Info.plist key or a file, such as StoreKit. */
  sign: string;
}

export function isFeature(name: string): name is Feature {
  return Object.hasOwn(FEATURE_ROWS, name);
}

/** The features a built app uses, each with what shows it. */
export function usedFeatures(facts: AppFacts): FeatureUse[] {
  return FEATURES.flatMap((feature): FeatureUse[] => {
    const { entitlements = [], frameworks = [], infoKeys = [], files = [] } = ROWS[feature];
    const sign =
      entitlements.find(e => facts.entitlements.has(e))?.replace('com.apple.developer.', '') ??
      frameworks.find(f => facts.frameworks.has(f)) ??
      infoKeys.find(facts.infoHas) ??
      files.find(facts.holds);
    return sign === undefined ? [] : [{ feature, sign }];
  });
}

/** A simulator's launchd remembers across boots which services are off from iOS 18.5 on. */
const REMEMBERS_SINCE = [18, 5] as const;

function remembersServicesOff(runtime: string): boolean {
  const [major, minor] = (/iOS-(\d+)-(\d+)/.exec(runtime) ?? []).slice(1).map(Number);
  if (major === undefined || minor === undefined) return false;
  return major > REMEMBERS_SINCE[0] || (major === REMEMBERS_SINCE[0] && minor >= REMEMBERS_SINCE[1]);
}

/** Which background services a lane's simulator goes without. */
export interface SlimPlan {
  /** The launchd services to leave off when it boots; none for a simulator that runs them all. */
  off: ReadonlySet<string>;
  /** The features the project keeps or the app uses, which a running simulator without them restarts to have. */
  needed: readonly Feature[];
  uses: readonly FeatureUse[];
  /** Why every service stays on; null when some are off. */
  full: 'kept' | 'forgets' | null;
}

function servicesOf(features: readonly Feature[]): ReadonlySet<string> {
  return new Set(features.flatMap(f => ROWS[f].services));
}

/**
 * Plans a simulator of `runtime` for an app that uses `uses`, in a project that keeps `keep`. The features in `guess` are
 * on when it boots too, but no simulator restarts for them.
 */
export function planSlim(runtime: string, keep: Keep, uses: readonly FeatureUse[], guess: readonly FeatureUse[] = []): SlimPlan {
  const full = keep === 'all' ? 'kept' : remembersServicesOff(runtime) ? null : 'forgets';
  if (keep === 'all' || full !== null) return { off: new Set(), needed: FEATURES, uses, full };
  const wanted = new Set<Feature>([...keep, ...uses.map(u => u.feature)]);
  const needed = FEATURES.filter(f => wanted.has(f));
  const on = servicesOf([...needed, ...guess.map(u => u.feature)]);
  return { off: new Set([...SLIMMABLE].filter(s => !on.has(s))), needed, uses, full };
}

/** The plan for a simulator that is to run, too, whatever one with `off` turned off runs. */
export function runningAlso(plan: SlimPlan, off: readonly string[]): SlimPlan {
  return { ...plan, off: new Set(off.filter(s => plan.off.has(s))) };
}

/** The services the plan needs that are off in a simulator with `off` turned off. */
export function servicesLacking(plan: SlimPlan, off: readonly string[]): string[] {
  const needed = plan.full === null ? servicesOf(plan.needed) : SLIMMABLE;
  return off.filter(s => needed.has(s));
}

/** The features the plan needs that a simulator with `off` turned off goes without. */
export function featuresLacking(plan: SlimPlan, off: readonly string[]): Feature[] {
  return featuresOff(off).filter(f => plan.needed.includes(f));
}

/** The features a simulator with `off` turned off goes without. */
export function featuresOff(off: Iterable<string>): Feature[] {
  const lacking = new Set(off);
  return FEATURES.filter(f => ROWS[f].services.some(s => lacking.has(s)));
}

/** What a slim simulator counts for in the memory budget: up to 1.5 GB was measured with an app driven by Maestro on iOS 26.5. */
export const SLIM_MEMORY_MB = 2000;

/** What each feature that is on adds. Few of them add this much alone, but an idle simulator with all of them on takes 3.4 GB. */
const FEATURE_MEMORY_MB = 60;

/**
 * What a running simulator with `off` turned off counts for in the memory budget. One that has the services on that every
 * slim simulator goes without, or most of them, counts as one that runs every service.
 */
export function memoryOfServices(off: readonly string[]): number {
  if (!runsSlim(off)) return DEVICE_MEMORY_MB.ios;
  const without = new Set(featuresOff(off));
  const on = FEATURES.filter(f => !without.has(f));
  const added = on.reduce((sum, f) => sum + (ROWS[f].memoryMb ?? FEATURE_MEMORY_MB), 0);
  return Math.min(DEVICE_MEMORY_MB.ios, SLIM_MEMORY_MB + added);
}

/**
 * Whether a simulator with `off` turned off runs slim. A runtime may turn a few services on again by itself, so most of the
 * ones no feature needs being off is enough.
 */
export function runsSlim(off: readonly string[]): boolean {
  return UNNEEDED.filter(s => off.includes(s)).length * 2 > UNNEEDED.length;
}
