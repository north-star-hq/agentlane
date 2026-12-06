export interface MaestroRelease {
  version: string;
  asset: string;
  size: number;
  sha256: string;
  url: string;
}

export const MAESTRO_RELEASE: MaestroRelease = {
  version: '2.11.0-agentlane.2',
  asset: 'maestro-2.11.0-agentlane.2.zip',
  size: 314_881_919,
  sha256: 'cf4bb7417bf85172fcc9e88b2033a9331770fed81bb0a085782c48f6ae952b1c',
  url: 'https://github.com/north-star-hq/agentlane/releases/download/maestro-v2.11.0-agentlane.2/maestro-2.11.0-agentlane.2.zip',
};
