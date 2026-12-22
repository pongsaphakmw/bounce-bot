import { useLingui } from "@lingui/react/macro";
import { useRouter } from "expo-router";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { LoadFailure } from "../../components/ui/load-failure";
import { errorText } from "../../lib/api/user-error";
import { CalendarAgendaList } from "../../lib/calendar/calendar-agenda-list";
import { useCalendarAgenda } from "../../lib/calendar/use-calendar-agenda";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { useBackToSettings } from "../../lib/settings/back-to-settings";

/** The events of the next days, day by day: your own and those of connected calendars. Read only. */
export default function CalendarScreen() {
  useBackToSettings();
  const { t } = useLingui();
  useScreenHeader({ title: t`My calendar` });
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const agenda = useCalendarAgenda();
  const error = agenda.error ? errorText(agenda.error, t`Try again.`) : "";

  if (!agenda.groups) {
    const loading = agenda.isFetching || !agenda.error;
    return (
      <View style={[styles.centered, sideInsets]}>
        {loading ? (
          <ActivityIndicator color={native.secondaryLabel} />
        ) : (
          <LoadFailure message={error} onRetry={agenda.retry} />
        )}
      </View>
    );
  }
  return (
    <CalendarAgendaList
      groups={agenda.groups}
      today={agenda.today}
      zone={agenda.zone}
      sourceNames={agenda.sourceNames}
      notices={agenda.notices}
      truncated={agenda.truncated}
      error={error}
      loadingMore={agenda.loadingMore}
      onLoadMore={agenda.loadMore}
      onOpenSource={(id) => router.push({ pathname: "/mcp-server", params: { id } })}
      onRefresh={agenda.refresh}
    />
  );
}

function createStyles() {
  return StyleSheet.create({
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
      backgroundColor: native.groupedPage,
    },
  });
}
