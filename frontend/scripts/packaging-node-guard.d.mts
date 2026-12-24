export declare const PACKAGING_NODE_MAJOR: number;
export declare function packagingNodeError(input: {
	nodeVersion: string;
	argv: readonly string[];
	env: Record<string, string | undefined>;
}): string | null;
export declare function assertPackagingNode(proc?: NodeJS.Process): void;
