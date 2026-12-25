import { type AiProfileConfig, getAreaConfig, type SlatuiConfig } from "../config/schema.ts";
import type { NodeRecord, PrivacyLevel } from "../core/types.ts";
import type { AiTaskRouteKey, ExplicitRouteChoice } from "./schemas.ts";
export class PrivacyRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrivacyRouteError";
  }
}

export interface ResolveAiRouteOptions {
  task?: AiTaskRouteKey;
  explicitRoute?: ExplicitRouteChoice;
  explicitProfile?: string;
  targetNode?: Pick<NodeRecord, "privacy" | "area_key"> | null;
  areaKey?: string | null;
  /** True for unspecified free-text CLI inputs (`slt <text>`). Forces private unless overridden. */
  freeText?: boolean;
}

export interface ResolvedAiRoute {
  profileName: string;
  profile: AiProfileConfig;
  requiredPrivacy: PrivacyLevel;
  trust: "private" | "cloud";
  reason: string;
}

export function resolveAiRoute(
  config: SlatuiConfig,
  options: ResolveAiRouteOptions = {},
): ResolvedAiRoute {
  const profiles = config.ai.profiles;
  const taskProfileName = options.task ? config.ai.routes[options.task] : undefined;

  let requiredPrivacy: PrivacyLevel;
  let reason: string;

  if (
    options.targetNode?.privacy === "private" &&
    (options.explicitRoute === "cloud" ||
      (options.explicitProfile && profiles[options.explicitProfile]?.trust === "cloud"))
  )
    throw new PrivacyRouteError("Private tasks require a private profile.");
  if (options.explicitRoute === "cloud") {
    requiredPrivacy = "public";
    reason = "explicit --route cloud";
  } else if (options.explicitRoute === "local") {
    requiredPrivacy = "private";
    reason = "explicit --route local";
  } else if (options.explicitProfile) {
    const chosen = profiles[options.explicitProfile];
    if (!chosen) {
      throw new PrivacyRouteError(
        `AI profile "${options.explicitProfile}" not found in config.toml. Run \`slt doctor --ai\` to inspect configured profiles.`,
      );
    }
    if (chosen.trust === "cloud") {
      // Per AI-DESIGN §4.1: explicit override is step 1 of the decision chain.
      return {
        profileName: options.explicitProfile,
        profile: chosen,
        requiredPrivacy: "public",
        trust: "cloud",
        reason: `explicit profile "${options.explicitProfile}"`,
      };
    }
    return {
      profileName: options.explicitProfile,
      profile: chosen,
      requiredPrivacy: "private",
      trust: "private",
      reason: `explicit profile "${options.explicitProfile}"`,
    };
  } else if (options.targetNode) {
    requiredPrivacy = options.targetNode.privacy;
    reason = `target node privacy (${options.targetNode.privacy})`;
  } else if (options.areaKey?.trim()) {
    requiredPrivacy = getAreaConfig(config, options.areaKey.trim())?.default_privacy ?? "private";
    reason = `area "${options.areaKey.trim()}" default_privacy (${requiredPrivacy})`;
  } else if (options.freeText) {
    requiredPrivacy = "private";
    reason = "unspecified free-text CLI input defaults to private";
  } else {
    requiredPrivacy = config.ai.default_privacy;
    reason = `global ai.default_privacy (${requiredPrivacy})`;
  }

  let candidateName: string | undefined;
  if (options.explicitProfile) {
    candidateName = options.explicitProfile;
  } else if (options.explicitRoute === "local") {
    candidateName =
      (taskProfileName && profiles[taskProfileName]?.trust === "private"
        ? taskProfileName
        : undefined) ?? config.ai.default_private_profile;
  } else if (options.explicitRoute === "cloud") {
    candidateName =
      (taskProfileName && profiles[taskProfileName]?.trust === "cloud"
        ? taskProfileName
        : undefined) ?? config.ai.default_cloud_profile;
  } else if (requiredPrivacy === "private") {
    candidateName =
      (taskProfileName && profiles[taskProfileName]?.trust === "private"
        ? taskProfileName
        : undefined) ?? config.ai.default_private_profile;
  } else {
    candidateName = taskProfileName ?? config.ai.default_cloud_profile;
  }

  const profile = candidateName ? profiles[candidateName] : undefined;
  if (!candidateName || !profile) {
    throw new PrivacyRouteError(
      requiredPrivacy === "private"
        ? `No private AI profile available (tried "${candidateName ?? "none"}"). Refusing to fall back to cloud. Add one with \`slt config ai add <name> --trust private --base-url <url> --set-default\` or inspect with \`slt doctor --ai\`.`
        : `No AI profile configured for "${candidateName ?? "none"}". Add one with \`slt config ai add <name> --trust cloud --set-default\` or inspect with \`slt doctor --ai\`.`,
    );
  }

  if (requiredPrivacy === "private" && profile.trust !== "private") {
    throw new PrivacyRouteError(
      `Fail-closed privacy guard: request requires trust="private" (${reason}), but profile "${candidateName}" has trust="${profile.trust}". Refusing to route to cloud. Fix with \`slt config ai add <name> --trust private --base-url <url> --set-default\`.`,
    );
  }

  return {
    profileName: candidateName,
    profile,
    requiredPrivacy,
    trust: profile.trust,
    reason,
  };
}
