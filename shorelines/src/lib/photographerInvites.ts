export function cameraSlug(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, 32);
}

export function inviteFromFragment(fragment: string) {
  return /^#invite=([A-Za-z0-9]{20}_[0-9a-f]{64})$/.exec(fragment)?.[1] ?? null;
}

const base =
  "https://github.com/ARBriterrey-sideproject/RSVP-app/releases/download/camera-relay-1.0.0/shorelines-relay-";
export const downloads = [
  { name: "Windows", url: base + "windows-x64.zip" },
  { name: "Mac (Apple chip: M1 or later)", url: base + "macos-arm64.zip" },
  { name: "Mac (Intel)", url: base + "macos-x86_64.zip" },
];
