declare module "virtual:hapsu-drift-replay-input" {
  export interface DriftReplayInputFixture {
    readonly id: string;
    readonly protocol: string;
    readonly raw: import("@hapsu/harness/core").Format2FixtureFile;
  }
  export interface DriftReplayInputPayload {
    readonly protocol: string;
    readonly fixtures: readonly DriftReplayInputFixture[];
  }
  export const driftReplayInput: DriftReplayInputPayload | null;
}
