import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { RoutineAccountWarning, RunActivityRow } from "@rakazo/contracts";
import { activityRunStatus, activitySections, isRunWaitingOnUser } from "@rakazo/core";
import {
  activityBrowserRouteLabel,
  activityPreview,
  runOutcomeLabel,
  runStatusLabel,
} from "@rakazo/i18n/activity";
import type { Href } from "expo-router";
import { useRouter } from "expo-router";
import type { ReactElement, ReactNode } from "react";
import { useMemo } from "react";
import { Text, View } from "react-native";
import type { MobileBot, MobileGroup } from "../../lib/api/mobile-types";
import { formatActivityRelativeTime } from "../../lib/inbox/activity";
import type { InboxRowAction } from "../../lib/inbox/inbox-swipe";
import { inboxRowActionList } from "../../lib/inbox/inbox-swipe";
import type { SpaceActivityStatus } from "../../lib/inbox/use-space-activity";
import { useThemedStyles } from "../../lib/native/native";
import { openAccountSignIn, useRoutineAccountWarnings } from "../../lib/routines/account-warnings";
import { BotAvatar } from "../bots/bot-avatar";
import { GroupAvatar } from "../bots/group-avatar";
import { ConnectorIcon } from "../integrations/connector-icon";
import type { RowMenuProps } from "./inbox-rows";
import { ChatSwipe, ConversationRow, FALLBACK_COLOR, SectionToggle } from "./inbox-rows";
import { createInboxStyles } from "./inbox-styles";

type SwipeTarget = { kind: "bot"; chat: MobileBot } | { kind: "group"; chat: MobileGroup };
type RowActions = { actions: InboxRowAction[]; onAction: (action: InboxRowAction) => void };

export type ActivitySwipe = RowMenuProps & {
  botAction: (action: InboxRowAction, bot: MobileBot) => void;
  groupAction: (action: InboxRowAction, group: MobileGroup) => void;
};

export function ActivitySection({
  activity,
  status,
  bots,
  groups,
  toggledSections,
  onToggleSection,
  openChat,
  swipe,
}: {
  activity: { active: RunActivityRow[]; recent: RunActivityRow[] };
  status: SpaceActivityStatus;
  bots: MobileBot[];
  groups: MobileGroup[];
  /** Section keys flipped from their default fold, stored with the inbox's collapsed sections. */
  toggledSections: ReadonlySet<string>;
  onToggleSection: (key: string) => void;
  openChat: (href: Href) => void;
  swipe?: ActivitySwipe;
}) {
  const styles = useThemedStyles(createInboxStyles);
  const { t } = useLingui();
  const accountWarnings = useRoutineAccountWarnings();
  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots]);
  const groupsById = useMemo(() => new Map(groups.map((group) => [group.id, group])), [groups]);
  // Only chats in the inbox, so a chat archived from here leaves at once, like its inbox row.
  const inInbox = (run: RunActivityRow) =>
    run.groupId ? groupsById.has(run.groupId) : botsById.has(run.botId);
  const sections = activitySections({
    active: activity.active.filter(inInbox),
    recent: activity.recent.filter(inInbox),
    bots,
    groups,
  });
  // The inbox's swipe actions and menu.
  const swipeable = (target: SwipeTarget, row: (actions?: RowActions) => ReactElement) => {
    if (!swipe) return row();
    const onAction = (action: InboxRowAction) =>
      target.kind === "bot"
        ? swipe.botAction(action, target.chat)
        : swipe.groupAction(action, target.chat);
    return (
      <ChatSwipe
        key={`${target.kind}:${target.chat.id}`}
        target={target}
        rowKey={`activity:${target.kind}:${target.chat.id}`}
        onAction={onAction}
        sections={swipe.sections}
        onOrganize={swipe.onOrganize}
        onEditSection={swipe.onEditSection}
        onSnooze={swipe.onSnooze && ((until) => swipe.onSnooze?.(target.kind, target.chat, until))}
      >
        {row({ actions: inboxRowActionList(target.chat), onAction })}
      </ChatSwipe>
    );
  };
  const runTarget = (run: RunActivityRow): SwipeTarget => {
    const group = run.groupId ? groupsById.get(run.groupId) : undefined;
    return group
      ? { kind: "group", chat: group }
      : { kind: "bot", chat: botsById.get(run.botId) as MobileBot };
  };
  const openRun = (run: RunActivityRow) => {
    const target = run.waitingMessageId ? { messageId: run.waitingMessageId } : {};
    if (run.groupId) {
      openChat({
        pathname: "/group-thread",
        params: { ...target, groupId: run.groupId, name: run.groupName ?? t`Group` },
      });
      return;
    }
    openChat({ pathname: "/thread", params: { ...target, botId: run.botId, name: run.botName } });
  };
  const runRows = (runs: RunActivityRow[], detailed = false) =>
    runs.map((run) => {
      const target = runTarget(run);
      return swipeable(target, (actions) => (
        <ActivityRow
          key={run.runId}
          run={run}
          unread={target.chat.unread}
          bot={botsById.get(run.botId)}
          detailed={detailed}
          onPress={() => openRun(run)}
          {...actions}
        />
      ));
    });
  const fold = (key: string, title: string, count: number, defaultOpen: boolean) => ({
    title,
    count,
    open: defaultOpen !== toggledSections.has(`activity:${key}`),
    onToggle: () => onToggleSection(`activity:${key}`),
  });
  const unreadCount = sections.unreadGroups.length + sections.unreadBots.length;

  const attentionCount = accountWarnings.length + sections.attention.length;

  if (attentionCount + sections.working.length + unreadCount + sections.recent.length === 0) {
    if (status === "loading") return null;
    return (
      <Text style={styles.empty}>
        {status === "failed" ? t`Could not load activity` : t`No runs yet`}
      </Text>
    );
  }
  return (
    <View style={styles.activitySection}>
      {attentionCount > 0 ? (
        <Fold {...fold("attention", t`Needs attention`, attentionCount, true)}>
          {accountWarnings.map((warning) => (
            <AccountRow key={warning.accountId} warning={warning} />
          ))}
          {runRows(sections.attention)}
        </Fold>
      ) : null}
      {sections.working.length > 0 ? (
        <Fold {...fold("working", t`Working`, sections.working.length, false)}>
          {runRows(sections.working)}
        </Fold>
      ) : null}
      {unreadCount > 0 ? (
        <Fold {...fold("unread", t`Unread`, unreadCount, true)}>
          {sections.unreadGroups.map((group) =>
            swipeable({ kind: "group", chat: group }, (actions) => (
              <ConversationRow
                key={group.id}
                title={group.name}
                preview={group.preview}
                time={formatActivityRelativeTime(group.updatedAt)}
                unread={group.unread}
                accessibilityLabel={[group.name, group.unread ? t`unread` : null]
                  .filter(Boolean)
                  .join(", ")}
                onPress={() =>
                  openChat({
                    pathname: "/group-thread",
                    params: { groupId: group.id, name: group.name },
                  })
                }
                avatar={<GroupAvatar members={group.members} />}
                {...actions}
              />
            )),
          )}
          {sections.unreadBots.map((bot) =>
            swipeable({ kind: "bot", chat: bot }, (actions) => (
              <ConversationRow
                key={bot.id}
                title={bot.name}
                preview={bot.preview}
                time={formatActivityRelativeTime(bot.updatedAt)}
                unread={bot.unread}
                accessibilityLabel={[bot.name, bot.unread ? t`unread` : null]
                  .filter(Boolean)
                  .join(", ")}
                onPress={() =>
                  openChat({ pathname: "/thread", params: { botId: bot.id, name: bot.name } })
                }
                avatar={
                  <BotAvatar
                    identity={bot.id}
                    color={bot.color}
                    avatarSet={bot.avatarSet}
                    motion="lazy"
                  />
                }
                {...actions}
              />
            )),
          )}
        </Fold>
      ) : null}
      {sections.recent.length > 0 ? (
        <Fold {...fold("recent", t`Recent`, sections.recent.length, true)}>
          {runRows(sections.recent, true)}
        </Fold>
      ) : null}
    </View>
  );
}

/** One account to sign in again; only its owner or an admin can tap through. */
function AccountRow({ warning }: { warning: RoutineAccountWarning }) {
  const router = useRouter();
  const count = warning.routineIds.length;
  const preview = warning.canRepair
    ? plural(count, { one: "Sign in again for # routine", other: "Sign in again for # routines" })
    : plural(count, {
        one: "An organization admin can sign it in for # routine",
        other: "An organization admin can sign it in for # routines",
      });
  return (
    <ConversationRow
      title={warning.name}
      unread={false}
      preview={preview}
      time=""
      accessibilityLabel={[warning.name, preview].join(", ")}
      onPress={() => {
        if (warning.canRepair) openAccountSignIn(router, warning);
      }}
      avatar={<ConnectorIcon name={warning.name} size={54} />}
    />
  );
}

function Fold({
  title,
  count,
  open,
  onToggle,
  children,
}: {
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const styles = useThemedStyles(createInboxStyles);
  return (
    <View>
      <View style={styles.sectionHeadingRow}>
        <SectionToggle title={title} count={count} collapsed={!open} onPress={onToggle} />
      </View>
      {open ? children : null}
    </View>
  );
}

function ActivityRow({
  run,
  unread,
  bot,
  detailed,
  onPress,
  actions,
  onAction,
}: Partial<RowActions> & {
  run: RunActivityRow;
  unread: boolean;
  bot?: MobileBot;
  /** Recent mixes outcomes, so its rows say how each run ended and when. */
  detailed: boolean;
  onPress: () => void;
}) {
  const { t } = useLingui();
  const shownStatus = activityRunStatus(run);
  const outcome = runOutcomeLabel(run.outcome);
  const status = outcome ?? runStatusLabel(shownStatus);
  const snippet = activityPreview(run);
  // Compact rows say nothing about status, but an outcome is what the row is listed for. The
  // section of a run that waits already says so.
  const line = detailed ? status : isRunWaitingOnUser(run.status) ? undefined : outcome;
  const preview = line ? (snippet ? `${line}: ${snippet}` : line) : snippet;
  // Compact rows hide tags, so the group stays in the title.
  const title = [run.botName, run.groupName].filter(Boolean).join(", ");
  const label = [
    title,
    unread ? t`unread` : null,
    status,
    activityBrowserRouteLabel(run.browserEgressRoute),
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <ConversationRow
      title={title}
      unread={unread}
      preview={preview}
      time={detailed ? formatActivityRelativeTime(run.updatedAt) : ""}
      accessibilityLabel={label}
      onPress={onPress}
      actions={actions}
      onAction={onAction}
      avatar={
        <BotAvatar
          identity={run.botId}
          color={bot?.color ?? FALLBACK_COLOR}
          avatarSet={bot?.avatarSet}
          status={shownStatus}
          motion="lazy"
        />
      }
    />
  );
}
