import { Check, KeyRound, X } from "lucide-react";
import { useEffect, useState } from "react";
import { AuthControls, AuthForm } from "../auth";
import { authClient, useSession } from "../auth-client";
import { BRAND_NAME } from "../components/BrandMark";
import { AppMenu } from "../components/ui/AppMenu";
import { LoadingState } from "../components/ui/Loading";
import {
	textWithElements,
	useDocumentLanguage,
	useInterfaceText,
} from "../interface-language";
import { fillText } from "../interface-text";
import { readOAuthRequest } from "../oauth-request";
import { usePageTitle } from "../router";

// ── OAuth sign-in and consent (REQ257) ───────────────────────
//
// The two pages the authorization server sends a browser to while an MCP
// client signs somebody in: `/app/oauth/sign-in`, then `/app/oauth/consent`.
// Both carry the client's signed authorization request in their query; the
// auth client's OAuth plugin (src/auth-client.ts) hands it back with the
// sign-in or the decision, and the server answers with the next address,
// which the auth client navigates to. The page decides nothing itself.

type ClientState =
	| { kind: "loading" }
	| { kind: "known"; name: string | null }
	| { kind: "unknown" };

/** The client's public name, read once there is a session to read it with. */
function useClientName(clientId: string | null, signedIn: boolean): ClientState {
	const [state, setState] = useState<ClientState>({ kind: "loading" });
	useEffect(() => {
		if (!clientId || !signedIn) return;
		let cancelled = false;
		setState({ kind: "loading" });
		authClient
			.$fetch<{ client_name?: string | null }>("/oauth2/public-client", {
				method: "GET",
				query: { client_id: clientId },
			})
			.then((result) => {
				if (cancelled) return;
				setState(
					result.error || !result.data
						? { kind: "unknown" }
						: { kind: "known", name: result.data.client_name || null },
				);
			})
			.catch(() => {
				if (!cancelled) setState({ kind: "unknown" });
			});
		return () => {
			cancelled = true;
		};
	}, [clientId, signedIn]);
	return state;
}

export function OAuthPage({ step }: { step: "signIn" | "consent" }) {
	const { text, language } = useInterfaceText();
	const words = text.account;
	usePageTitle(words.oauthPageTitle);
	useDocumentLanguage(language);

	const request = readOAuthRequest(window.location.search);
	const { data: session, isPending } = useSession();
	const email = session?.user?.email ?? null;
	const askingConsent = step === "consent" && Boolean(email);
	const client = useClientName(request?.clientId ?? null, askingConsent);
	const [deciding, setDeciding] = useState(false);
	const [failed, setFailed] = useState(false);

	const decide = async (accept: boolean) => {
		setDeciding(true);
		setFailed(false);
		// The answer is the client's redirect URI with a code, or with
		// `access_denied`; the auth client's redirect plugin navigates to it.
		const result = await authClient
			.$fetch("/oauth2/consent", { method: "POST", body: { accept } })
			.catch(() => ({ error: true }));
		if ("error" in result && result.error) {
			setFailed(true);
			setDeciding(false);
		}
	};

	const frame = (content: React.ReactNode) => (
		<div className="min-h-screen w-full bg-void bg-grid bg-noise flex items-center justify-center p-6">
			<div className="absolute top-4 right-4 z-20 flex items-center gap-2">
				<AuthControls />
				<AppMenu />
			</div>
			<div className="relative z-10 w-full max-w-md flex flex-col gap-5">
				{content}
			</div>
		</div>
	);

	const notice = (message: string) =>
		frame(
			<div className="flex flex-col items-center gap-3 text-center">
				<KeyRound size={20} className="text-accent" />
				<p className="text-sm text-text-muted">{message}</p>
			</div>,
		);

	if (!request) return notice(words.oauthRequestMissing);
	if (isPending) return frame(<LoadingState />);

	if (!askingConsent) {
		return frame(
			<>
				<header className="flex flex-col gap-2">
					<KeyRound size={20} className="text-accent" />
					<h1 className="text-2xl font-bold tracking-tight">
						{words.oauthSignInHeading}
					</h1>
					<p className="text-sm text-text-muted">
						{fillText(words.oauthSignInIntro, { brand: BRAND_NAME })}
					</p>
				</header>
				{/* Signing in or creating an account here continues the client's
				    request: the server answers with the consent page's address. */}
				<AuthForm initialMode="signin" returnTo={undefined} onDone={() => {}} />
			</>,
		);
	}

	if (client.kind === "loading") return frame(<LoadingState />);
	if (client.kind === "unknown") return notice(words.oauthClientUnknown);

	// The name is whatever the client registered itself under, so it is drawn
	// as text and set apart; the address it returns to is shown beside it.
	const clientName = (
		<strong className="text-text break-words">
			{client.name ?? words.oauthUnnamedClient}
		</strong>
	);
	return frame(
		<>
			<header className="flex flex-col gap-2">
				<KeyRound size={20} className="text-accent" />
				<h1 className="text-2xl font-bold tracking-tight">
					{textWithElements(words.oauthConsentHeading, { client: clientName })}
				</h1>
				<p className="text-sm text-text-muted">
					{textWithElements(words.oauthConsentIntro, {
						email: <span className="text-text">{email}</span>,
						client: clientName,
					})}
				</p>
			</header>
			<ul className="flex flex-col gap-2 text-sm">
				{[words.oauthCanListTemplates, words.oauthCanCreate, words.oauthCanRead].map(
					(capability) => (
						<li key={capability} className="flex items-start gap-2">
							<Check size={16} className="mt-0.5 shrink-0 text-success" />
							<span>{capability}</span>
						</li>
					),
				)}
			</ul>
			<p className="text-sm text-text-muted">{words.oauthCannot}</p>
			{request.returnHost && (
				<p className="font-mono text-xs text-text-dim">
					{textWithElements(words.oauthReturnsTo, {
						host: <span className="text-text break-all">{request.returnHost}</span>,
					})}
				</p>
			)}
			{failed && (
				<p role="alert" className="text-sm text-error">
					{words.oauthDecisionFailed}
				</p>
			)}
			<div className="flex flex-col gap-2 sm:flex-row">
				<button
					type="button"
					className="btn-primary flex-1 inline-flex items-center justify-center gap-2"
					disabled={deciding}
					onClick={() => void decide(true)}
				>
					<Check size={16} />
					{words.oauthAllow}
				</button>
				<button
					type="button"
					className="btn-secondary flex-1 inline-flex items-center justify-center gap-2"
					disabled={deciding}
					onClick={() => void decide(false)}
				>
					<X size={16} />
					{words.oauthDeny}
				</button>
			</div>
		</>,
	);
}
