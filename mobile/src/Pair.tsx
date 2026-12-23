import React, { useState, useEffect, useRef } from 'react';
import {
  Platform,
  View,
  Text,
  TextInput,
  ScrollView,
  KeyboardAvoidingView,
  Linking,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { ScanLine, ShieldCheck, Smartphone, Monitor } from 'lucide-react-native';
import {
  invitation,
  validLink,
  serverLabel,
  type Invite,
  type Link,
  type Claim,
} from './protocol';
import { request, saveLink } from './api';
import { Brand, Button, S, Hills, color } from './ui';
import { PageFrame } from './chrome/Motion';

type Pending = Claim & { origin: string; deadline: number };
export default function Pair({ paired }: { paired: (link: Link) => void }) {
  const [permission, ask] = useCameraPermissions();
  const [scan, setScan] = useState(false);
  const [manual, setManual] = useState(false);
  const [text, setText] = useState('');
  const [invite, setInvite] = useState<Invite>();
  const [pending, setPending] = useState<Pending>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const scanned = useRef(false);
  function parse(raw: string) {
    setScan(false);
    setError('');
    try {
      setInvite(invitation(raw));
      setText('');
      setManual(false);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function camera() {
    setError('');
    try {
      const access = permission?.granted ? permission : await ask();
      if (!access.granted) {
        setError('Allow camera access in Settings or paste an invitation.');
        return;
      }
      scanned.current = false;
      setScan(true);
    } catch {
      setError('Camera unavailable. Paste your invitation instead.');
    }
  }
  async function claim() {
    if (!invite || busy) return;
    setBusy(true);
    setError('');
    try {
      const { origin, ticket } = invite;
      const res = await request<Claim>({ origin, token: ticket }, '/claim', 'POST', {
        name: Platform.OS === 'ios' ? (Platform.isPad ? 'iPad' : 'iPhone') : 'Android',
      });
      if (
        !validLink({ origin, token: res.poll }) ||
        typeof res.code !== 'string' ||
        !/^[0-9]{6}$/.test(res.code) ||
        typeof res.profile !== 'string' ||
        !Number.isFinite(res.expires_in)
      )
        throw new Error('Invalid server response.');
      setPending({
        ...res,
        origin,
        deadline: Date.now() + Math.min(res.expires_in + 1, 120) * 1000,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setInvite(undefined);
    }
  }
  useEffect(() => {
    if (!pending) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll(p: Pending) {
      try {
        if (Date.now() > p.deadline)
          throw new Error('Invitation expired. Pair again from your computer.');
        const res = await request<{ pending?: boolean; token?: string }>(
          { origin: p.origin, token: p.poll },
          '/exchange',
          'POST',
        );
        if (res.pending) {
          if (!cancelled) timer = setTimeout(() => poll(p), 1800);
          return;
        }
        const link = { origin: p.origin, token: res.token };
        if (!validLink(link)) throw new Error('Invalid device response.');
        if (cancelled) {
          await request(link, '/me', 'DELETE');
          return;
        }
        setBusy(true);
        try {
          await saveLink(link);
        } catch {
          await request(link, '/me', 'DELETE').catch(() => {});
          throw new Error(
            'Could not save access on this device. Check Devices on the computer and try again.',
          );
        }
        paired(link);
      } catch (e) {
        if (!cancelled) {
          setBusy(false);
          setPending(undefined);
          setError((e as Error).message);
        }
      }
    }
    timer = setTimeout(() => poll(pending), 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pending, paired]);

  const stage = pending
    ? 'verify'
    : invite
      ? 'confirm'
      : scan
        ? 'scan'
        : manual
          ? 'manual'
          : 'welcome';
  const content = (
    <KeyboardAvoidingView
      style={S.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        key={stage}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[S.content, { paddingTop: 22, gap: 14 }]}
      >
        <Brand />
        <View style={S.spacer} />
        {pending ? (
          <>
            <ShieldCheck size={42} color={color.accent} />
            <Text style={S.title}>Match the code</Text>
            <Text style={S.body}>Approve on your computer only if all six digits match.</Text>
            <View style={[S.panel, { alignItems: 'center', paddingVertical: 24 }]}>
              <Text
                style={{
                  fontSize: 39,
                  color: color.accent,
                  letterSpacing: 4,
                  fontWeight: '600',
                  fontVariant: ['tabular-nums'],
                }}
              >
                {pending.code.slice(0, 3)} {pending.code.slice(3)}
              </Text>
              <Text style={S.muted}>
                {pending.profile} · {serverLabel(pending.origin)}
              </Text>
            </View>
            <Text style={S.muted}>
              Pairing follows this computer across profiles at this address. Waiting for
              approval in LingChat → Devices…
            </Text>
            <Button
              label="Cancel"
              disabled={busy}
              subtle
              onPress={async () => {
                setBusy(true);
                setPending(undefined);
                try {
                  await request(
                    { origin: pending.origin, token: pending.poll },
                    '/claim',
                    'DELETE',
                  );
                } catch {
                  setError(
                    'Pairing stopped. Check Devices on your computer for any remaining invitation or phone.',
                  );
                } finally {
                  setBusy(false);
                }
              }}
            />
          </>
        ) : invite ? (
          <>
            <Monitor size={38} color={color.accent} />
            <Text style={S.title}>Connect to LingChat?</Text>
            <Text selectable style={S.h2}>
              {serverLabel(invite.origin)}
            </Text>
            <Text style={S.body}>
              Check that this address matches the one in Devices on your computer.
            </Text>
            <Button label="Request pairing" busy={busy} onPress={claim} />
            <Button
              label="Cancel"
              disabled={busy}
              subtle
              onPress={() => setInvite(undefined)}
            />
          </>
        ) : scan ? (
          <>
            <Text style={S.h2}>Scan your invitation</Text>
            <View style={{ aspectRatio: 1, overflow: 'hidden', borderRadius: 24 }}>
              <CameraView
                style={S.flex}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                onMountError={() => {
                  setScan(false);
                  setError('Camera unavailable. Paste your invitation instead.');
                }}
                onBarcodeScanned={(event) => {
                  if (!scanned.current) {
                    scanned.current = true;
                    parse(event.data);
                  }
                }}
              />
            </View>
            <Button label="Cancel" subtle onPress={() => setScan(false)} />
          </>
        ) : manual ? (
          <>
            <Text style={S.h2}>Paste invitation</Text>
            <Text style={S.muted}>
              On your computer choose “Pair without a camera” and copy the one-time invitation.
            </Text>
            <TextInput
              style={[S.input, { minHeight: 118, textAlignVertical: 'top' }]}
              value={text}
              autoFocus
              onChangeText={setText}
              maxLength={1024}
              autoCapitalize="none"
              autoCorrect={false}
              multiline
              placeholder="One-time invitation"
              placeholderTextColor={color.muted}
              selectionColor={Platform.OS === 'android' ? color.highlight : color.accent}
              cursorColor={color.accent}
              accessibilityLabel="One-time invitation"
            />
            <Button
              label="Continue"
              disabled={!text.trim()}
              onPress={() => parse(text.trim())}
            />
            <Button
              label="Back"
              subtle
              onPress={() => {
                setManual(false);
                setText('');
                setError('');
              }}
            />
          </>
        ) : (
          <>
            <View style={[S.hero, { minHeight: 188 }]}>
              <Hills />
              <Smartphone color={color.accent} size={29} />
              <Text style={S.label}>LINGCHAT MOBILE</Text>
              <Text style={[S.h2, { maxWidth: '65%' }]}>Pair your phone</Text>
            </View>
            <Text style={[S.body, { marginVertical: 6 }]}>
              On your computer, open LingChat and choose{' '}
              <Text style={{ fontWeight: '600' }}>Devices → Pair a phone</Text>. Scan the QR
              code here, then compare the numbers.
            </Text>
            <Button label="Scan QR code" icon={ScanLine} disabled={busy} onPress={camera} />
            <Button
              label="Paste invitation"
              disabled={busy}
              subtle
              onPress={() => {
                setManual(true);
                setError('');
              }}
            />
            {permission?.canAskAgain === false && !permission.granted && (
              <Button
                label="Open Settings"
                subtle
                onPress={() => void Linking.openSettings()}
              />
            )}
          </>
        )}
        {error && (
          <Text accessibilityRole="alert" style={S.alert}>
            {error}
          </Text>
        )}
        <View style={S.spacer} />
        <View style={[S.row, { justifyContent: 'center' }]}>
          <ShieldCheck size={16} color={color.green} />
          <Text style={S.muted}>Encrypted · Wi-Fi, Tailscale, relay or HTTPS</Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
  return <PageFrame id={stage}>{content}</PageFrame>;
}
