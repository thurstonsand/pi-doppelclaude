import { doppelclaudePlugin } from "./plugin.ts";

export const messages = doppelclaudePlugin.messages({
  en: {
    title: "Claude Code",
    signedIn: "Signed in through Claude Code",
    signedOut: "Claude Code is signed out. Run claude auth login on this machine.",
    unavailable: "Claude Code's models can't be listed.",
    ownSignIn: "Claude Code signs in by itself: run claude auth login on this machine.",
    fixedCache: "Claude Code manages its own prompt cache.",
    details: "Details",
  },
});
