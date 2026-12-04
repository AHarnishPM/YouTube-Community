// User settings, saved in chrome.storage.sync. Shared by the popup and the YouTube content scripts.
const DEFAULT_SETTINGS = {
  overlayEnabled: true,
  // Community notes have their own switch, so they can stay on with comments hidden (or the other way round).
  notesEnabled: true,
  // "top" or "bottom", then "left", "center", or "right"; or "custom" after dragging the comments.
  position: "top-center",
  // With position "custom": the comments' center and top edge, as fractions of the player's width and height.
  customX: 0.5,
  customY: 0.05,
  // Comments appear this many seconds before their timestamp and stay until this many seconds after.
  // (A negative leadSeconds means they appear after the timestamp.)
  leadSeconds: 2.5,
  lingerSeconds: 5.5,
  fontSize: 16,
  // Percent of the background's darkness, 20–100.
  backgroundOpacity: 60,
  showZeroLikes: true,
};

const TOGGLE_SHORTCUT_KEY = "b";
