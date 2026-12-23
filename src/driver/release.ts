export interface MaestroRelease {
  version: string;
  asset: string;
  size: number;
  sha256: string;
  url: string;
}

export const MAESTRO_RELEASE: MaestroRelease = {
  version: '2.14.0-agentlane.1',
  asset: 'maestro-2.14.0-agentlane.1.zip',
  size: 349_332_772,
  sha256: 'a36be9327ff8781d56ebfe502b5f52e621a42b1060cd2dcef13824b0bfa39d86',
  url: 'https://github.com/north-star-hq/agentlane/releases/download/maestro-v2.14.0-agentlane.1/maestro-2.14.0-agentlane.1.zip',
};
