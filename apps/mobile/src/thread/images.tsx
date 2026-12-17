import type { AssetRef, HostedFileScope, TeamChatFile } from "@openorc/protocol";
import { useQuery } from "@tanstack/react-query";
import { useContext, useEffect, useState } from "react";
import { Image, Keyboard, Pressable, View, type DimensionValue } from "react-native";
import { assetUri, chatFileUri, cloud, cloudFileUri, threadFileUri, useLinkRead } from "../client";
import { CloudFileScopeContext } from "../cloud/cloud-files";
import { useOwnCloud } from "../cloud/use-own-cloud";
import { OLDER_MAC_IMAGE } from "../connection/link-connection";
import { Text } from "../ui/Text";
import { ImageViewer } from "./ImageViewer";

/** The asset an attachment path names on the Mac: its stored file name. */
export const attachmentRef = (path: string): AssetRef => ({ kind: "attachment", name: path.split(/[\\/]/).pop() ?? path });

const IMAGE_PATH = /\.(png|jpe?g|gif|webp|heic|avif)$/i;
export const isImagePath = (path: string) => IMAGE_PATH.test(path);

/** An image the transcript names, fetched from the Mac once and kept on the phone; `key` is the ref. */
const readAsset = (key: string) => assetUri(JSON.parse(key) as AssetRef);

/**
 * An agent's image stands no taller than the desktop's, so a tall one is a tile beside the column rather than a page
 * of it, and a wide one fits inside a 21:9 frame rather than shrinking to a strip.
 */
const TALLEST = 320;
const WIDEST = 21 / 9;

/** An image's width over its height once it has loaded. */
function useAspect(uri: string | null): number | null {
  const [aspect, setAspect] = useState<number | null>(null);
  useEffect(() => {
    if (!uri) return;
    let current = true;
    Image.getSize(
      uri,
      (width, height) => current && height > 0 && setAspect(width / height),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [uri]);
  return aspect;
}

/**
 * An image in the transcript as an r16 tile that opens full screen. `compact` is the prompt's thumbnail size; an
 * agent's image takes the column's width.
 */
export function ImageTile({ asset, label, compact = false }: { asset: AssetRef; label: string; compact?: boolean }) {
  return <Tile loaded={useLinkRead(JSON.stringify(asset), readAsset)} label={label} compact={compact} />;
}

/** An image a cloud thread's message carries, read through the phone's own session once and kept; as `ImageTile`. */
export function CloudImageTile({ path, label, compact = false }: { path: string; label: string; compact?: boolean }) {
  const scope = useContext(CloudFileScopeContext);
  const hosted = useOwnCloud() ? cloud.hosted : null;
  const read = useQuery({ queryKey: ["cloud.file", scope?.spaceId, path], queryFn: () => cloudFileUri(hosted!, scope!, path), enabled: Boolean(hosted && scope), staleTime: Infinity });
  return <Tile loaded={cloudLoaded(read.data, Boolean(read.error || !hosted || !scope))} label={label} compact={compact} />;
}

/** An image a team chat message carries, read through the phone's own session once and kept; as `ImageTile`. */
export function ChatImageTile({ scope, file }: { scope: HostedFileScope | null; file: TeamChatFile }) {
  const hosted = useOwnCloud() ? cloud.hosted : null;
  const read = useQuery({ queryKey: ["chat.file", scope?.spaceId, file.id], queryFn: () => chatFileUri(hosted!, scope!, file), enabled: Boolean(hosted && scope), staleTime: Infinity });
  return <Tile loaded={cloudLoaded(read.data, Boolean(read.error || !hosted || !scope))} label={file.name} compact={false} />;
}

/** A picture in a cloud thread's folder, read from OpenOrc Cloud through the phone's own session; as `ImageTile`. */
export function CloudThreadFileTile({ threadId, path, label }: { threadId: string; path: string; label: string }) {
  const hosted = useOwnCloud() ? cloud.hosted : null;
  const read = useQuery({ queryKey: ["cloud.threadFiles.raw", threadId, path], queryFn: () => threadFileUri(hosted!, threadId, path), enabled: Boolean(hosted), retry: false });
  return <Tile loaded={cloudLoaded(read.data, Boolean(read.error || !hosted))} label={label} compact={false} />;
}

type Loaded = { state: "ready"; value: string } | { state: "failed"; reason?: string } | { state: "loading" };

/** Where a cloud file's read stands: its cached copy, a read that cannot go or failed, or one on its way. */
function cloudLoaded(uri: string | undefined, failed: boolean): Loaded {
  if (uri) return { state: "ready", value: uri };
  return failed ? { state: "failed" } : { state: "loading" };
}

/**
 * An agent's image at its own shape, as wide as the column allows and no taller than `TALLEST`, so the frame hugs the
 * picture. Until the column is measured it takes the column's width.
 */
function frame(aspect: number | null, column: number): { width: DimensionValue; height?: number; aspectRatio?: number } {
  const shape = Math.min(WIDEST, aspect ?? 16 / 9);
  if (!column) return { width: "100%", aspectRatio: shape };
  const width = Math.min(column, TALLEST * shape);
  return { width, height: width / shape };
}

function Tile({ loaded, label, compact }: { loaded: Loaded; label: string; compact: boolean }) {
  const [open, setOpen] = useState(false);
  const [column, setColumn] = useState(0);
  const aspect = useAspect(loaded.state === "ready" ? loaded.value : null);
  // A prompt's thumbnail is a 72 pt square; an agent's image takes the column at its own shape, within reason.
  const size = compact ? { width: 72, height: 72 } : frame(aspect, column);
  const tile =
    loaded.state === "ready" ? (
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={label}
        onPress={() => {
          Keyboard.dismiss();
          setOpen(true);
        }}
        className="overflow-hidden rounded-xl bg-surface-2"
        style={size}
      >
        <Image source={{ uri: loaded.value }} accessibilityIgnoresInvertColors style={{ width: "100%", height: "100%" }} resizeMode={compact ? "cover" : "contain"} />
        {/* An edge over the picture, so a light one still reads as a picture on the light ground. */}
        <View pointerEvents="none" className="absolute inset-0 rounded-xl border border-line" />
      </Pressable>
    ) : (
      <View className="items-center justify-center rounded-xl bg-surface-2 px-6" style={size}>
        {loaded.state === "failed" ? <Text className="text-center text-xs text-ink-4">{loaded.reason === OLDER_MAC_IMAGE ? OLDER_MAC_IMAGE : "Image unavailable"}</Text> : null}
      </View>
    );
  return (
    <>
      {compact ? tile : <View onLayout={(event) => setColumn(event.nativeEvent.layout.width)}>{tile}</View>}
      {open && loaded.state === "ready" ? <ImageViewer uri={loaded.value} label={label} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
