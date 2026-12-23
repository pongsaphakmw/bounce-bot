import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Routine, RoutineAccountWarning } from "@rakazo/contracts";
import { Fragment } from "react";
import { ScrollView, StyleSheet } from "react-native";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { routineRowDetail, routineRowLabel } from "../../lib/routines/routine";
import { NativeSwitch } from "../native/native-switch";
import { SettingsGroup, SettingsRow, useStackedSettings } from "../settings/settings-group";

export type RoutineListProps = {
  routines: Routine[];
  timeZone: string | undefined;
  /** False while a delete is in flight. */
  canDelete: boolean;
  onOpen: (routine: Routine) => void;
  onToggle: (routine: Routine, active: boolean) => void;
  onDelete: (routine: Routine) => void;
  /** Accounts that need a new sign-in while some of these routines wait on them. */
  accountWarnings?: RoutineAccountWarning[];
  onSignIn: (warning: RoutineAccountWarning) => void;
};

/** Settings-style rows; iOS adds the system swipe to delete. Here a long press deletes. */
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
  const styles = useThemedStyles(createStyles);
  const stacked = useStackedSettings();
  const sideInsets = useSideInsets();
  return (
    <ScrollView
      style={[styles.screen, sideInsets]}
      contentContainerStyle={[styles.content, stacked && styles.compactContent]}
      contentInsetAdjustmentBehavior="automatic"
    >
      <SettingsGroup>
        {routines.map((routine) => {
          const deleteLabel = t`Delete ${ph({ name: routine.name })}`;
          const switchLabel = t`Active: ${ph({ name: routine.name })}`;
          const warning = accountWarnings.find((item) => item.routineIds.includes(routine.id));
          const name = warning?.name;
          const row = (
            <SettingsRow
              key={routine.id}
              accessibilityRole="button"
              accessibilityLabel={routineRowLabel(routine)}
              // The row is one element for screen readers, so its switch and delete are actions.
              accessibilityActions={[
                { name: "toggle", label: switchLabel },
                ...(canDelete ? [{ name: "delete", label: deleteLabel }] : []),
              ]}
              onAccessibilityAction={({ nativeEvent }) =>
                nativeEvent.actionName === "delete"
                  ? onDelete(routine)
                  : onToggle(routine, !routine.active)
              }
              title={routine.name}
              detail={routineRowDetail(routine, timeZone)}
              onPress={() => onOpen(routine)}
              onLongPress={canDelete ? () => onDelete(routine) : undefined}
              trailing={
                <NativeSwitch
                  accessibilityLabel={switchLabel}
                  value={routine.active}
                  onValueChange={(active) => onToggle(routine, active)}
                />
              }
            />
          );
          if (!warning) return row;
          return (
            <Fragment key={routine.id}>
              {row}
              {warning.canRepair ? (
                <SettingsRow
                  accessibilityRole="button"
                  tinted
                  title={t`Sign in again`}
                  detail={t`${name} needs a new sign-in`}
                  onPress={() => onSignIn(warning)}
                />
              ) : (
                <SettingsRow title={t`An organization admin needs to sign in ${name} again`} />
              )}
            </Fragment>
          );
        })}
      </SettingsGroup>
    </ScrollView>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32 },
    compactContent: { paddingHorizontal: 8 },
  });
}
