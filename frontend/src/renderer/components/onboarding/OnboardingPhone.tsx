// The mobile app's logical screen width on an iPhone, and the workers the
// onboarding's phone illustration lists.

export const PHONE_SCREEN_WIDTH = 393;

export type PhoneWorkerStatus = "working" | "needs_input" | "mergeable" | "review_pending";

export type PhoneWorker = {
	id: string;
	provider: string;
	title: string;
	status: PhoneWorkerStatus;
	minutesAgo: number;
	branch?: string;
	pr?: number;
};
