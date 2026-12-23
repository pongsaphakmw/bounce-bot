import {
  Button,
  HStack,
  List,
  Rectangle,
  Section,
  SwipeActions,
  Text,
  Toggle,
  VStack,
} from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  buttonStyle,
  contentShape,
  font,
  foregroundStyle,
  frame,
  labelStyle,
  labelsHidden,
  lineLimit,
  listRowBackground,
  listRowInsets,
  listRowSeparator,
  padding,
  scrollContentBackground,
  shapes,
  tint,
  toggleStyle,
} from "@expo/ui/swift-ui/modifiers";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { PlatformColor, StyleSheet } from "react-native";
import { native, useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { routineRowDetail, routineRowLabel } from "../../lib/routines/routine";
import { NativeInsetList, useInsetListEdges } from "../native/native-inset-list";
import type { RoutineListProps } from "./routine-list";

/** A SwiftUI inset list, for the system switch and swipe to delete. */
export function RoutineList({
  routines,
  timeZone,
  canDelete,
  onOpen,
  onToggle,
  onDelete,
  accountWarnings = [],
  onSignIn,
}: RoutineListProps) {
  const { t } = useLingui();
  const edges = useInsetListEdges();
  const tokens = useMobileTokens();
  // Re-rendered with the appearance, so the rows read the new theme's `native` colours.
  useResolvedAppearance();
  return (
    // The app's settings colours, as on the profile, instead of the system grouped ones.
    <NativeInsetList
      background={native.groupedPage}
      modifiers={[scrollContentBackground("hidden")]}
    >
      <Section modifiers={edges.modifiers} header={edges.header} footer={edges.footer}>
        <List.ForEach>
          {routines.map((routine, index) => {
            const detail = routineRowDetail(routine, timeZone);
            const switchLabel = t`Active: ${ph({ name: routine.name })}`;
            const warning = accountWarnings.find((item) => item.routineIds.includes(routine.id));
            const name = warning?.name;
            return (
              <SwipeActions
                key={routine.id}
                modifiers={[
                  listRowInsets({ top: 0, leading: 0, bottom: 0, trailing: 0 }),
                  listRowBackground(native.groupedCell),
                  listRowSeparator("hidden"),
                ]}
              >
                <VStack alignment="leading" spacing={0}>
                  {/* The settings groups' own divider (colour, width and inset), not the system line. */}
                  {index > 0 ? (
                    <Rectangle
                      modifiers={[
                        frame({ height: StyleSheet.hairlineWidth * 2 }),
                        foregroundStyle(native.separator),
                        padding({ leading: 16 }),
                      ]}
                    />
                  ) : null}
                  <HStack
                    spacing={12}
                    modifiers={[
                      padding({ horizontal: 16, vertical: 12 }),
                      frame({ minHeight: 52 }),
                    ]}
                  >
                    <Button
                      onPress={() => onOpen(routine)}
                      modifiers={[
                        buttonStyle("plain"),
                        accessibilityLabel(routineRowLabel(routine)),
                      ]}
                    >
                      <VStack
                        alignment="leading"
                        spacing={2}
                        modifiers={[
                          frame({ maxWidth: Number.POSITIVE_INFINITY, alignment: "leading" }),
                          contentShape(shapes.rectangle()),
                        ]}
                      >
                        <Text modifiers={[lineLimit(1), foregroundStyle(tokens.foreground)]}>
                          {routine.name}
                        </Text>
                        {detail ? (
                          <Text
                            modifiers={[
                              lineLimit(2),
                              font({ textStyle: "footnote" }),
                              foregroundStyle({ type: "hierarchical", style: "secondary" }),
                            ]}
                          >
                            {detail}
                          </Text>
                        ) : null}
                      </VStack>
                    </Button>
                    <Toggle
                      isOn={routine.active}
                      label={switchLabel}
                      onIsOnChange={(active) => onToggle(routine, active)}
                      modifiers={[
                        toggleStyle("switch"),
                        labelsHidden(),
                        accessibilityLabel(switchLabel),
                      ]}
                    />
                  </HStack>
                  {warning ? (
                    <HStack spacing={12} modifiers={[padding({ horizontal: 16, bottom: 12 })]}>
                      <Text
                        modifiers={[
                          font({ textStyle: "footnote" }),
                          foregroundStyle(PlatformColor("systemOrange")),
                          frame({ maxWidth: Number.POSITIVE_INFINITY, alignment: "leading" }),
                        ]}
                      >
                        {warning.canRepair
                          ? t`${name} needs a new sign-in`
                          : t`An organization admin needs to sign in ${name} again`}
                      </Text>
                      {warning.canRepair ? (
                        <Button
                          label={t`Sign in again`}
                          onPress={() => onSignIn(warning)}
                          modifiers={[buttonStyle("borderless"), font({ textStyle: "footnote" })]}
                        />
                      ) : null}
                    </HStack>
                  ) : null}
                </VStack>
                {canDelete ? (
                  <SwipeActions.Actions allowsFullSwipe={false}>
                    <Button
                      label={t`Delete`}
                      systemImage="trash"
                      modifiers={[
                        labelStyle("iconOnly"),
                        // Red by tint, not the destructive role: SwiftUI removes a row as soon
                        // as a destructive swipe button is tapped, even when the alert is cancelled.
                        tint(PlatformColor("systemRed")),
                        accessibilityLabel(t`Delete ${ph({ name: routine.name })}`),
                      ]}
                      onPress={() => onDelete(routine)}
                    />
                  </SwipeActions.Actions>
                ) : null}
              </SwipeActions>
            );
          })}
        </List.ForEach>
      </Section>
    </NativeInsetList>
  );
}
