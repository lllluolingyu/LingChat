import React from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, Text, View } from 'react-native';
import { Camera, FileText, FolderOpen, Images, X } from 'lucide-react-native';
import { color, S } from './ui';
import { fileLabel } from './attachments';
import type { Attachments, Source } from './useAttachments';

const sources = [
  { id: 'photos', label: 'Photos', icon: Images },
  { id: 'camera', label: 'Camera', icon: Camera },
  { id: 'files', label: 'Files', icon: FolderOpen },
] as const;

export function AttachmentTray({
  attachments,
  open,
  select,
  uploading,
}: {
  attachments: Attachments;
  open: boolean;
  select: (source: Source) => void;
  uploading: boolean;
}) {
  const { files, picking, replace } = attachments;
  return (
    <>
      {!!files.length && (
        <ScrollView
          horizontal
          style={{ flexGrow: 0 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ gap: 8, paddingHorizontal: 16, paddingBottom: 8 }}
        >
          {files.map((file, i) => (
            <View
              key={i}
              style={[
                S.row,
                {
                  backgroundColor: color.panel,
                  borderWidth: 1,
                  borderColor: color.line,
                  borderRadius: 14,
                  paddingLeft: 8,
                  maxWidth: 245,
                },
              ]}
            >
              {file.kind === 'image' ? (
                <Image
                  source={{ uri: file.uri }}
                  style={{ width: 36, height: 36, borderRadius: 8 }}
                />
              ) : (
                <FileText size={22} color={color.accent} />
              )}
              <View style={{ flexShrink: 1 }}>
                <Text
                  numberOfLines={1}
                  ellipsizeMode="middle"
                  style={{ color: color.ink, fontWeight: '500' }}
                >
                  {file.name}
                </Text>
                <Text style={{ color: color.muted, fontSize: 12 }}>{fileLabel(file.size)}</Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={'Remove ' + file.name}
                disabled={uploading || picking}
                onPress={() => replace(files.filter((_, j) => j !== i))}
                style={({ pressed }) => [
                  S.icon,
                  { opacity: pressed || picking || uploading ? 0.4 : 1 },
                ]}
              >
                <X size={17} color={color.muted} />
              </Pressable>
            </View>
          ))}
        </ScrollView>
      )}
      {open && (
        <View
          style={[S.row, { justifyContent: 'space-evenly', marginBottom: 8, flexWrap: 'wrap' }]}
        >
          {sources.map(({ id, label, icon: Icon }) => (
            <Pressable
              key={id}
              accessibilityRole="button"
              onPress={() => select(id)}
              style={({ pressed }) => [
                S.row,
                {
                  minHeight: 44,
                  paddingHorizontal: 10,
                  borderRadius: 14,
                  backgroundColor: pressed ? color.tint : color.panel,
                },
              ]}
            >
              <Icon color={color.accent} size={19} />
              <Text style={{ fontSize: 15, color: color.ink, fontWeight: '500' }}>{label}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {(picking || uploading) && (
        <View style={[S.row, { paddingHorizontal: 22, paddingBottom: 8 }]}>
          <ActivityIndicator color={color.accent} />
          <Text style={S.muted}>
            {picking ? 'Preparing attachments…' : 'Sending attachments…'}
          </Text>
        </View>
      )}
    </>
  );
}
