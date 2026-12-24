import { isBotAvatarValue, parseBotAvatarValue, parseWardrobe } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { botLookWithColor, newBotLookInput } from "../bots/bot-look.js";
import {
  bounceLook,
  illustratedAvatar,
  restoredAvatarColor,
  wardrobeChoices,
} from "./illustrated-avatar.js";

it("starts graphic and matte bots plain with none selected until customized", () => {
  for (const set of ["matte", "graphic"] as const) {
    expect(
      wardrobeChoices(set, "#FF781C", "bot").flatMap((g) =>
        g.items.filter((o) => o.selected).map((o) => o.item),
      ),
    ).toEqual(["none", "none"]);
  }
});

it("keeps the bot's outfit and accessory across recoloring, creation and pack changes", () => {
  const id = "bot";
  const choose = (value: string, set: "graphic" | "birds", item: string) =>
    wardrobeChoices(set, value, id)
      .flatMap((g) => g.items)
      .find((option) => option.item === item)!.value;
  const prop = choose("#FF781C", "graphic", "coffee");
  const outfit = choose(prop, "birds", "sailor");
  const value = botLookWithColor(choose(outfit, "graphic", "wizard"), "#2A92FE");
  expect(isBotAvatarValue(value)).toBe(true);
  expect(parseBotAvatarValue(value)).toEqual({ kind: "color", color: "#2A92FE" });
  expect(newBotLookInput("graphic", { color: value, id, identity: "preview" })).toEqual({
    color: value,
    id,
  });
  for (const set of ["matte", "graphic", "birds"] as const) {
    expect(
      wardrobeChoices(set, value, id).flatMap((g) =>
        g.items.filter((o) => o.selected).map((o) => o.item),
      ),
    ).toEqual(set === "birds" ? ["sailor"] : ["wizard", "coffee"]);
  }
  expect(isBotAvatarValue(value.replace("coffee", "unknown"))).toBe(false);
});

it("keeps a picked character through set changes, recoloring, creation and restore", () => {
  const pick = (value: string, set: "bounce" | "graphic", item: string) =>
    wardrobeChoices(set, value, "bot")
      .flatMap((g) => g.items)
      .find((option) => option.item === item)!.value;
  const value = botLookWithColor(
    pick(pick("#FF781C", "bounce", "slide"), "graphic", "wizard"),
    "#2A92FE",
  );
  expect(newBotLookInput("bounce", { color: value, id: "new", identity: "preview" }).color).toBe(
    value,
  );
  expect(restoredAvatarColor({ id: "new", color: value, avatarSet: "bounce" })).toBe(value);
  expect(bounceLook("bounce", value, "new")).toEqual({ character: "slide", color: "#2A92FE" });
});

it("leaves a wardrobe without a character as it was in every other set", () => {
  const color = "#FF781C::wear_mail.none.pilot";
  for (const avatarSet of ["graphic", "matte", "birds"] as const) {
    expect(restoredAvatarColor({ id: "bot", color, avatarSet })).toBe(color);
    for (const { value } of wardrobeChoices(avatarSet, color, "bot").flatMap((g) => g.items))
      expect(parseWardrobe(value)?.wardrobe).not.toHaveProperty("character");
  }
  // The family reads the character from the id, so a new id must bring it along.
  const restored = restoredAvatarColor({ id: "old", color, avatarSet: "bounce" });
  expect(bounceLook("bounce", restored, "new")).toEqual(bounceLook("bounce", color, "old"));
});

it("draws a three-digit color like its six-digit form", () => {
  expect(illustratedAvatar("bounce", "#a3f", "bot")).toBe(
    illustratedAvatar("bounce", "#AA33FF", "bot"),
  );
});

it("keeps uploaded avatars and explicit studio shapes; never embeds arbitrary input in the art", () => {
  for (const value of [
    "#FF781C::shape_2",
    "data:image/png;base64,abc",
    "#fff::wear_mail.none.<script>",
  ]) {
    expect(illustratedAvatar("graphic", value, "bot")).toBeUndefined();
    expect(wardrobeChoices("graphic", value, "bot")).toEqual([]);
    expect(restoredAvatarColor({ id: "bot", color: value, avatarSet: "graphic" })).toBe(value);
  }
});

it("restores an automatic wardrobe and imported palette color under a new bot id", () => {
  for (const avatarSet of ["birds", "bounce", "graphic", "matte"]) {
    const color = restoredAvatarColor({ id: "old", color: "violet", avatarSet });
    expect(isBotAvatarValue(color)).toBe(true);
    const before = illustratedAvatar(avatarSet, "violet", "old");
    expect(before).toBeDefined();
    expect(illustratedAvatar(avatarSet, color, "new")).toEqual(before);
    expect(restoredAvatarColor({ id: "new", color, avatarSet })).toBe(color);
  }
});
