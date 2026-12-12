// The daemon, or the Cloud control plane, enriches this request with the interrupted
// task and response tail. Continue starts another turn in the existing conversation;
// it is not an exact execution checkpoint.
export const CONTINUE_STOPPED_TURN_PROMPT = "Continue from where you stopped.";
