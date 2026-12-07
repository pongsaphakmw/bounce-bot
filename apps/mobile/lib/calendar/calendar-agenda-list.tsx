import { useLingui } from "@lingui/react/macro";
import type { AppCalendarEvent } from "@rakazo/contracts";
import type { AgendaGroup, DayKey } from "@rakazo/core";
import { calendarEventKey } from "@rakazo/core";
import { useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { NativeActionButton } from "../../components/native/native-action-button";
import {
  SettingsGroup,
  SettingsRow,
  useStackedSettings,
} from "../../components/settings/settings-group";
import { mobileTokens } from "../appearance/appearance";
import { useDateLocale } from "../i18n/i18n";
import { useSideInsets } from "../layout/side-insets";
import { native, useThemedStyles } from "../native/native";
import type { SourceNotice } from "./calendar";
import { agendaDayLabel, agendaRowText, calendarLoadFailure, sourceNoticeLabel } from "./calendar";

export type CalendarAgendaListProps = {
  groups: AgendaGroup<AppCalendarEvent>[];
  today: DayKey;
  zone: string;
  /** Connected calendars' names by id, for the rows that come from one. */
  sourceNames: ReadonlyMap<string, string>;
  /** Connected calendars that cannot be read, shown above the days. */
  notices: SourceNotice[];
  /** Some window held more events than it returned. */
  truncated: boolean;
  /** A failed read while earlier days are still shown. */
  error: string;
  loadingMore: boolean;
  onLoadMore: () => void;
  onOpenSource: (connectorId: string) => void;
  onRefresh: () => Promise<void>;
};

/** Settings-style groups, one per day with events, then a way to read the days after them. */
export function CalendarAgendaList({
  groups,
  today,
  zone,
  sourceNames,
  notices,
  truncated,
  error,
  loadingMore,
  onLoadMore,
  onOpenSource,
  onRefresh,
}: CalendarAgendaListProps) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const stacked = useStackedSettings();
  const sideInsets = useSideInsets();
  const locale = useDateLocale();
  const [refreshing, setRefreshing] = useState(false);
  return (
    <ScrollView
      style={[styles.screen, sideInsets]}
      contentContainerStyle={[styles.content, stacked && styles.compactContent]}
      contentInsetAdjustmentBehavior="automatic"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            void onRefresh().finally(() => setRefreshing(false));
          }}
        />
      }
    >
      {error ? (
        <Text accessibilityRole="alert" style={styles.note}>
          {calendarLoadFailure(error)}
        </Text>
      ) : null}
      <SettingsGroup>
        {notices.map((notice) => {
          const signIn = notice.status === "needs_sign_in";
          return (
            <SettingsRow
              key={notice.connectorId}
              title={notice.name}
              detail={sourceNoticeLabel(notice.status)}
              accessibilityRole={signIn ? "button" : undefined}
              chevron={signIn ? "right" : undefined}
              onPress={signIn ? () => onOpenSource(notice.connectorId) : undefined}
            />
          );
        })}
      </SettingsGroup>
      {groups.map(({ day, items }) => (
        <SettingsGroup key={day} label={agendaDayLabel(day, today, locale)}>
          {items.map((item) => {
            const { title, detail } = agendaRowText(item, zone, locale, sourceNames);
            return (
              <SettingsRow
                key={calendarEventKey(item.event)}
                title={title}
                titleLines={2}
                detail={detail}
                leading={<EventMarker own={item.event.ref.calendar.source === "own"} />}
              />
            );
          })}
        </SettingsGroup>
      ))}
      {groups.length === 0 ? <Text style={styles.empty}>{t`No upcoming events.`}</Text> : null}
      {truncated ? <Text style={styles.note}>{t`Some events are not shown.`}</Text> : null}
      <NativeActionButton
        label={t`Load more`}
        busy={loadingMore}
        fill
        prominence="secondary"
        onPress={onLoadMore}
      />
    </ScrollView>
  );
}

/** Filled for the account's own events and outlined for a connected calendar's, so no colour is needed. */
function EventMarker({ own }: { own: boolean }) {
  const styles = useThemedStyles(createStyles);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.marker, own ? styles.markerOwn : styles.markerConnected]}
    />
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32, gap: 20 },
    compactContent: { paddingHorizontal: 8 },
    note: { color: native.secondaryLabel, fontSize: 15, paddingHorizontal: 16 },
    empty: {
      color: native.secondaryLabel,
      fontSize: 17,
      textAlign: "center",
      paddingVertical: 24,
    },
    marker: { width: 12, height: 12, borderRadius: 6 },
    markerOwn: { backgroundColor: tokens.primary },
    markerConnected: { borderWidth: 2, borderColor: tokens.mutedForeground },
  });
}
