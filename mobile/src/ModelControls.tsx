import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Keyboard, Pressable, StyleSheet, Text, View } from 'react-native';
import { Check, ChevronDown, Cpu, Gauge, X } from 'lucide-react-native';
import { ChatDialog } from './chrome/ChatDialog';
import { Action, Button, color, S } from './ui';
import {
  destination,
  optionLabel,
  type ModelChange,
  type ModelPicker,
  type ModelOption,
} from './models';

export function ModelSetup({
  setup,
  start,
  pending,
}: {
  setup: { choices: ModelOption[]; history: boolean; requiresConsent: boolean; reason?: 'changed' | 'unknown' };
  start: (name?: string) => void;
  pending: boolean;
}) {
  const [requested, setRequested] = useState<ModelOption>();
  const cancel = () => setRequested(undefined);
  useEffect(() => setRequested(undefined), [setup]);
  return (
    <View style={styles.confirm}>
      <Text style={S.h2}>
        {setup.requiresConsent
          ? 'Confirm where to send this chat'
          : 'The selected model is unavailable'}
      </Text>
      {(setup.requiresConsent || setup.reason) && (
        <Text style={S.body}>
          {setup.reason === 'changed'
            ? 'The saved model destination changed. '
            : setup.reason === 'unknown'
              ? 'This older chat has no recorded model destination. '
              : ''}
          Check the provider before sharing this conversation.
        </Text>
      )}
      {setup.history && <Text style={S.body}>Your saved chat is unchanged.</Text>}
      {setup.choices.map((item) =>
        item.status === 'ready' ? (
          <Button
            key={item.name}
            label={'Use ' + destination(item)}
            disabled={pending}
            onPress={() => setRequested(item)}
          />
        ) : (
          <Text key={item.name} style={S.muted}>
            {destination(item)} · {optionLabel(item)}
          </Text>
        ),
      )}
      <Text style={S.body}>
        Check the model settings on your computer. Restart the server after changing your profile.
      </Text>
      <Button label="Try again" subtle busy={pending} onPress={() => start()} />
      {requested && setup.choices.includes(requested) && !pending && (
        <ChatDialog title="Switch model?" meta={destination(requested)} close={cancel}>
          <View style={styles.confirm}>
            <Text style={S.body}>
              Retained messages, attachments, tool results and profile memory may be sent to
              another provider.
            </Text>
            <Button
              label="Switch model"
              onPress={() => {
                cancel();
                start(requested.name);
              }}
            />
            <Button label="Cancel" subtle onPress={cancel} />
          </View>
        </ChatDialog>
      )}
    </View>
  );
}

type Menu = { kind: 'model' | 'effort' } | { kind: 'confirm'; name: string; target: string };

type Props = {
  picker?: ModelPicker;
  enabled: boolean;
  switching: boolean;
  error?: string;
  dismissError: () => void;
  select: (change: ModelChange) => void;
};

export function ModelControls({
  picker,
  enabled,
  switching,
  error,
  dismissError,
  select,
}: Props) {
  const [menu, setMenu] = useState<Menu>();
  // A confirmation belongs only to the idle viewer and selection that opened it.
  useEffect(() => setMenu(undefined), [picker, enabled]);
  function open(kind: 'model' | 'effort') {
    Keyboard.dismiss();
    setMenu({ kind });
  }
  function close() {
    setMenu(undefined);
  }
  if (!picker && !error) return null;
  const multiple = !!picker && picker.names.length > 1;
  return (
    <View style={styles.controls}>
      {!!error && (
        <View style={S.row}>
          <Text accessibilityRole="alert" style={[S.alert, S.flex]}>
            {error}
          </Text>
          <Action label="Dismiss model error" plain icon={X} onPress={dismissError} />
        </View>
      )}
      {switching ? (
        <View accessibilityLiveRegion="polite" style={[S.row, styles.control]}>
          <ActivityIndicator size="small" color={color.accent} />
          <Text style={S.muted}>Switching…</Text>
        </View>
      ) : (
        picker && (
          <View style={S.spread}>
            <Pressable
              accessibilityRole={multiple ? 'button' : 'text'}
              accessibilityLabel={'Model, ' + picker.model + ', ' + picker.name}
              accessibilityState={{ disabled: multiple && !enabled }}
              disabled={!enabled || !multiple}
              onPress={() => open('model')}
              style={({ pressed }) => [S.flex, styles.control, pressed && styles.pressed]}
            >
              <Cpu size={16} color={color.muted} />
              <Text
                numberOfLines={1}
                style={[styles.value, (!enabled || !multiple) && styles.muted]}
              >
                {picker.model}
              </Text>
              {multiple && <ChevronDown size={15} color={color.muted} />}
            </Pressable>
            {picker.efforts.length > 1 && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={'Reasoning effort, ' + picker.effort}
                accessibilityState={{ disabled: !enabled }}
                disabled={!enabled}
                onPress={() => open('effort')}
                style={({ pressed }) => [
                  styles.control,
                  styles.effort,
                  pressed && styles.pressed,
                ]}
              >
                <Gauge size={16} color={color.muted} />
                <Text numberOfLines={1} style={[styles.value, !enabled && styles.muted]}>
                  {picker.effort}
                </Text>
                <ChevronDown size={15} color={color.muted} />
              </Pressable>
            )}
          </View>
        )
      )}
      {picker && enabled && menu && (
        <ChatDialog
          title={
            menu.kind === 'confirm'
              ? 'Switch model?'
              : menu.kind === 'model'
                ? 'Model'
                : 'Reasoning effort'
          }
          meta={
            menu.kind === 'confirm'
              ? 'Current model · ' + picker.model
              : picker.model + ' · ' + picker.backend
          }
          close={close}
        >
          {menu.kind === 'confirm' ? (
            <View style={styles.confirm}>
              <Text style={S.body}>
                Switching to <Text style={styles.name}>{menu.target}</Text> may send retained
                messages, attachments, tool results and profile memory to another provider.
              </Text>
              <Button
                label="Switch model"
                onPress={() => {
                  close();
                  select({ kind: 'model', name: menu.name, confirmed: true });
                }}
              />
              <Button label="Cancel" subtle onPress={close} />
            </View>
          ) : (
            (menu.kind === 'model' ? picker.names : picker.efforts).map((value) => {
              const active = value === (menu.kind === 'model' ? picker.name : picker.effort);
              const choice =
                menu.kind === 'model'
                  ? picker.choices?.find((item) => item.name === value)
                  : undefined;
              const unavailable = !!choice && !active && choice.status !== 'ready';
              return (
                <Pressable
                  key={value}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: active, disabled: unavailable }}
                  disabled={unavailable}
                  onPress={() => {
                    if (active) close();
                    else if (menu.kind === 'model')
                      setMenu({
                        kind: 'confirm',
                        name: value,
                        target: choice ? destination(choice) : value,
                      });
                    else {
                      close();
                      select({ kind: 'effort', level: value });
                    }
                  }}
                  style={({ pressed }) => [styles.option, (pressed || active) && styles.pressed]}
                >
                  <View style={S.flex}>
                    <Text style={[S.body, active && styles.name, unavailable && styles.muted]}>
                      {choice ? destination(choice) : value}
                    </Text>
                    {choice && <Text style={S.muted}>{optionLabel(choice)}</Text>}
                  </View>
                  {active && <Check size={18} color={color.accent} />}
                </Pressable>
              );
            })
          )}
        </ChatDialog>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  controls: { width: '92%', maxWidth: 630, alignSelf: 'center' },
  control: { ...S.row, minHeight: 44, gap: 6, paddingHorizontal: 10, borderRadius: 18 },
  value: { ...S.link, fontSize: 14, flexShrink: 1 },
  muted: { color: color.muted },
  effort: { maxWidth: '43%' },
  option: {
    ...S.spread,
    minHeight: 48,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 12,
  },
  pressed: { backgroundColor: color.tint },
  name: { fontWeight: '600', color: color.accent },
  confirm: { gap: 14 },
});
