import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { AppActivity } from './activity';
import { ApiError, request } from './api';
import { healthNote, healthRows, type HealthReport } from './health';
import type { Link } from './protocol';
import { S } from './ui';

type Props = {
  link: Link;
  activity: AppActivity;
  profileId?: string;
  profileChanged: () => void;
  expired: () => void;
};

// This panel is mounted only on Device. A backgrounded or unpaired phone
// should never initiate another connection just to refresh its diagnostics.
export function HomeHealth({ link, activity, profileId, profileChanged, expired }: Props) {
  const { foreground } = useSyncExternalStore(activity.subscribe, activity.snapshot);
  const [report, setReport] = useState<HealthReport>();
  const [checked, setChecked] = useState<Date>();
  const [busy, setBusy] = useState(true);
  const [revision, refresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      if (cancelled || !activity.snapshot().foreground) return;
      setBusy(true);
      try {
        const next = await request<HealthReport>(link, '/health');
        if (cancelled) return;
        if (next.profile_id !== profileId) return profileChanged();
        setReport(next);
      } catch (error) {
        if (cancelled) return;
        setReport(undefined);
        if (error instanceof ApiError && error.status === 401) return expired();
      }
      setChecked(new Date());
      setBusy(false);
      timer = setTimeout(read, 30_000);
    }
    setReport(undefined);
    if (foreground) void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activity, foreground, link, profileId, profileChanged, expired, revision]);

  const note = report ? healthNote(report) : '';
  return (
    <View style={S.panel}>
      <View style={S.spread}>
        <Text style={S.label}>HOME HEALTH</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh Home health"
          disabled={busy}
          hitSlop={10}
          onPress={() => refresh((n) => n + 1)}
        >
          <Text style={busy ? S.muted : S.link}>{busy ? 'Checking…' : 'Refresh'}</Text>
        </Pressable>
      </View>
      {report ? (
        <>
          <Text style={report.status === 'healthy' ? S.body : S.alert} accessibilityLiveRegion="polite">
            {report.status === 'healthy' ? 'Healthy' : 'Degraded'}
          </Text>
          {note ? <Text style={S.alert}>{note}</Text> : null}
          {healthRows(report).map(([name, value]) => (
            <View style={[S.spread, { flexWrap: 'wrap' }]} key={name}>
              <Text style={S.muted}>{name}</Text>
              <Text style={S.body}>{value}</Text>
            </View>
          ))}
        </>
      ) : !busy ? (
        <Text style={S.alert}>Cannot reach Home. Check the server or your connection.</Text>
      ) : null}
      {checked && !busy && (
        <Text style={S.muted}>{report ? 'Checked' : 'Tried'} {checked.toLocaleTimeString()}</Text>
      )}
    </View>
  );
}
