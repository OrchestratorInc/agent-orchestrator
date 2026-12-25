/**
 * The most requests api.ts sends to one host at once on iOS (see
 * requestLanes.ts): iOS ran 5-6 per host at once in the lab, so 6 does not
 * add a queue of its own. requestLaneLimit.android.ts has Android's.
 */
export const LANE_LIMIT = 6;
