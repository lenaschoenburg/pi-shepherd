import type { ActionMenu } from "./actions.ts";

export function unsafePreview(text: string): boolean {
	return /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text.replaceAll("\n", ""));
}

export function replyPreview(menu: ActionMenu): string {
	if (!menu.reply || !menu.prNumber) throw new Error("No single draft available. Re-inspect the flow.");
	const { target, body } = menu.reply;
	if ([menu.repo, target.author, target.path].some(field => field?.includes("\n"))) {
		throw new Error("Cannot display the destination safely. Review manually.");
	}
	const location = target.path ? ` at ${target.path}${target.line != null ? `:${target.line}` : ""}` : "";
	const destination = target.kind === "review_thread"
		? `Review comment #${target.commentId} by @${target.author}${location}`
		: `PR conversation comment (in response to @${target.author})`;
	return `${menu.repo} · PR #${menu.prNumber}\n${destination}\n\nExact public text:\n${body}`;
}
