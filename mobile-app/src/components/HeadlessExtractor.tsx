/**
 * Invisible WebView that extracts metadata for a URL-only node and
 * updates it in the background. Fires onDone when complete (success or fail).
 *
 * The server publishes a realtime notification after updateNode commits, so CollectionDetailScreen
 * refreshes automatically via useCollectionRealtime when data is enriched.
 */

import { useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { updateNode } from '../lib/api';
import {
  getStreamingExtractorScript,
  parseExtractorMessage,
} from '../lib/extractor';

export type EnrichJob = {
  nodeId: string;
  version: number;
  collectionId: string;
  url: string;
};

export function HeadlessExtractor({
  job,
  token,
  onDone,
}: {
  job: EnrichJob;
  token: string;
  onDone: () => void;
}) {
  const doneRef = useRef(false);

  function finish() {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone();
  }

  async function handleMessage(event: WebViewMessageEvent) {
    const msg = parseExtractorMessage(event.nativeEvent.data);
    // Partial updates only matter to a visible preview; wait for the final one.
    if (!msg || msg.type === 'METADATA_PARTIAL') return;
    try {
      if (msg.type === 'METADATA_RESULT') {
        const data = msg.data;
        // Only update if we extracted a real title (not the URL itself)
        if (data.title && data.title !== job.url) {
          await updateNode(token, job.collectionId, job.nodeId, {
            expectedVersion: job.version,
            title: data.title,
            properties: {
              url: job.url,
              imageUrl: data.imageUrl ?? undefined,
              price: data.price ?? undefined,
              description: data.description ?? undefined,
            },
          });
        }
      }
    } catch (error) {
      // Best-effort: the node keeps its URL-only state and stays editable.
      console.warn('[HeadlessExtractor] enrichment failed:', error);
    }
    finish();
  }

  return (
    <View style={styles.offscreen}>
      <WebView
        source={{ uri: job.url }}
        injectedJavaScriptBeforeContentLoaded={getStreamingExtractorScript()}
        onMessage={handleMessage}
        onError={finish}
        javaScriptEnabled
      />
    </View>
  );
}

const styles = StyleSheet.create({
  // WKWebView ignores width:0/height:0 briefly on first render — push off-screen instead
  offscreen: {
    position: 'absolute',
    left: -9999,
    top: -9999,
    width: 1,
    height: 1,
    overflow: 'hidden',
  },
});
