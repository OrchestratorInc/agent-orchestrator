/**
 * Android's cap (see requestLaneLimit.ts). OkHttp runs 5 per host, but at 5 a
 * message sent right after a return still waited a round trip in OkHttp's own
 * queue, behind something outside the lanes (emulator, 2.5 s round trip: 3/3
 * sends 6.4-6.5 s at 5 vs 4.0-6.5 s, median 4.1 s, at 4); 4 keeps it out.
 */
export const LANE_LIMIT = 4;
