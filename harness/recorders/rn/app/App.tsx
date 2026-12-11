// One screen: the scenario runner (from the recorder's scenarios.json), free-play buttons for
// every SDK call, and what the recorder received. See harness/recorders/rn/CHECKLIST.md.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { type ActionId, actionArgs, isActionId, runAction, trafficRunning } from "./src/actions";
import { resolveRecorderUrl, saveRecorderUrl } from "./src/config";
import { driveH3, driveScenario } from "./src/h3-driver";
import { RecorderClient, type Scenario, type Status } from "./src/recorder";
import { createSdks, type Sdks } from "./src/sdks";

const FREE_PLAY: { label: string; id: ActionId }[] = [
  { label: "S track", id: "seg.track" },
  { label: "S screen", id: "seg.screen" },
  { label: "S identify", id: "seg.identify" },
  { label: "S group", id: "seg.group" },
  { label: "S alias", id: "seg.alias" },
  { label: "S reset", id: "seg.reset" },
  { label: "S flush", id: "seg.flush" },
  { label: "P capture", id: "ph.capture" },
  { label: "P screen", id: "ph.screen" },
  { label: "P identify", id: "ph.identify" },
  { label: "P $set", id: "ph.set_person" },
  { label: "P group", id: "ph.group" },
  { label: "P alias", id: "ph.alias" },
  { label: "P reset", id: "ph.reset" },
  { label: "P flush", id: "ph.flush" },
  { label: "M track", id: "mp.track" },
  { label: "M screen", id: "mp.screen" },
  { label: "M identify", id: "mp.identify" },
  { label: "M profile", id: "mp.set_profile" },
  { label: "M group", id: "mp.group" },
  { label: "M alias", id: "mp.alias" },
  { label: "M reset", id: "mp.reset" },
  { label: "M flush", id: "mp.flush" },
  { label: "all flush", id: "both.flush" },
  { label: "probe", id: "probe" },
];

function Button(props: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      style={[styles.button, props.primary && styles.primary, props.disabled && styles.disabled]}
    >
      <Text style={[styles.buttonText, props.primary && styles.primaryText]}>{props.label}</Text>
    </Pressable>
  );
}

export default function App() {
  const [recorder, setRecorder] = useState<RecorderClient | null>(null);
  const [urlSource, setUrlSource] = useState("");
  const [urlDraft, setUrlDraft] = useState("");
  const [sdks, setSdks] = useState<Sdks | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [online, setOnline] = useState(false);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [log, setLog] = useState<{ id: number; line: string }[]>([]);
  const logSeq = useRef(0);
  const [waitUntil, setWaitUntil] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const appState = useRef(AppState.currentState);

  const say = useCallback((line: string) => {
    const t = new Date().toISOString().slice(11, 19);
    logSeq.current += 1;
    const id = logSeq.current;
    setLog((prev) => [{ id, line: `${t} ${line}` }, ...prev].slice(0, 40));
  }, []);

  // Start-up: find the recorder, create both SDK clients, announce the app start.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const { url, source } = await resolveRecorderUrl();
      if (cancelled) return;
      const client = new RecorderClient(url);
      setRecorder(client);
      setUrlSource(source);
      setUrlDraft(url);
      try {
        const clients = await createSdks(url);
        if (cancelled) return;
        setSdks(clients);
        const posthogVersion =
          typeof clients.posthog.getLibraryVersion === "function"
            ? clients.posthog.getLibraryVersion()
            : undefined;
        await client.device(
          "app_start",
          posthogVersion ? { "posthog-react-native": posthogVersion } : undefined,
        );
        const file = await client.scenarios();
        setScenarios(file.scenarios);
        setOnline(true);
        say(`recorder ${url} (${source})`);
        if (__DEV__ && process.env.EXPO_PUBLIC_HAPSU_DRIVE_H3 === "1") {
          await driveH3(client, clients, file.scenarios);
        } else if (__DEV__ && process.env.EXPO_PUBLIC_HAPSU_DRIVE === "1") {
          await driveScenario(client, clients, file.scenarios);
        }
      } catch (error) {
        say(`recorder setup failed at ${url}: ${String(error)}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [say]);

  // Poll the recorder for the scenario state and the requests it received.
  useEffect(() => {
    if (recorder === null) return;
    const tick = async () => {
      try {
        setStatus(await recorder.status());
        if (!online) {
          setOnline(true);
          const file = await recorder.scenarios();
          setScenarios(file.scenarios);
        }
      } catch {
        setOnline(false);
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 2000);
    return () => clearInterval(timer);
  }, [recorder, online]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      appState.current = next;
      void recorder?.appState(next).catch(() => undefined);
    });
    return () => sub.remove();
  }, [recorder]);

  const scenario = scenarios.find((s) => s.id === status?.run?.scenario) ?? null;
  const nextIndex = (status?.run?.step ?? -1) + 1;
  const nextStep = scenario?.steps[nextIndex] ?? null;
  const waiting = waitUntil !== null && waitUntil > now;

  const runNextStep = async () => {
    if (!recorder || !sdks || !scenario || !nextStep) return;
    setBusy(true);
    try {
      // The recorder records the step and applies proxy steps (fail / recover) itself.
      await recorder.step(nextIndex);
      if (nextStep.do) {
        if (!isActionId(nextStep.do)) throw new Error(`unknown action ${nextStep.do}`);
        say(await runAction(sdks, nextStep.do, actionArgs(nextStep), scenario));
      } else if (nextStep.proxy) {
        say(`recorder: ${nextStep.proxy}`);
      } else {
        say(`step ${nextIndex + 1}: ${nextStep.manual ?? "wait"}`);
      }
      if (nextStep.wait_s) setWaitUntil(Date.now() + nextStep.wait_s * 1000);
      setStatus(await recorder.status());
    } catch (error) {
      say(`step failed: ${String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const free = async (id: ActionId) => {
    if (!sdks) return;
    try {
      say(await runAction(sdks, id, {}, scenario));
    } catch (error) {
      say(`${id} failed: ${String(error)}`);
    }
  };

  const control = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      say(label);
      if (recorder) setStatus(await recorder.status());
    } catch (error) {
      say(`${label} failed: ${String(error)}`);
    }
  };

  const run = status?.run ?? null;
  const done = scenario !== null && nextStep === null;

  return (
    <View style={styles.root}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Hapsu RN Recorder</Text>
        <Text style={online ? styles.ok : styles.bad}>
          {online ? "● 녹화기 연결됨" : "● 녹화기에 연결되지 않음"} {recorder?.base ?? ""} (
          {urlSource})
        </Text>
        {status && (
          <Text style={styles.small}>
            세션 {status.session} · {status.upstream}
          </Text>
        )}

        <Text style={styles.h2}>시나리오</Text>
        {run && (
          <View style={styles.card}>
            <Text style={styles.bold}>
              {run.scenario} {run.title_ko ? `— ${run.title_ko}` : ""}
            </Text>
            <Text style={styles.small}>
              단계 {Math.min(nextIndex, run.steps_total)}/{run.steps_total} 완료 · 단계 이름{" "}
              {run.phase ?? "-"} · {run.elapsed_s}s · 요청 {run.requests}{" "}
              {JSON.stringify(run.by_status)}
            </Text>
            {Object.entries(run.by_sdk).map(([sdk, c]) => (
              <Text key={sdk} style={styles.small}>
                {sdk}: 요청 {c.requests}, 실패 {c.failed}, 마지막 {c.last_status}
              </Text>
            ))}
            {status && status.plan.length > 0 && (
              <Text style={styles.bad}>
                프록시 오류 응답 중: {status.plan.map((p) => p.action ?? p.status).join(", ")}
              </Text>
            )}
            {trafficRunning() && <Text style={styles.small}>트래픽 생성 중</Text>}
            {nextStep && (
              <View style={styles.step}>
                <Text style={styles.bold}>다음 단계 {nextIndex + 1}</Text>
                <Text>{nextStep.ko}</Text>
              </View>
            )}
            {waiting && waitUntil !== null && (
              <Text style={styles.wait}>대기 중: {Math.ceil((waitUntil - now) / 1000)}초 남음</Text>
            )}
            {done && (
              <Text style={styles.ok}>모든 단계 완료. 아래 '저장하고 종료'를 누르세요.</Text>
            )}
            <View style={styles.row}>
              <Button
                label={waiting ? "대기 중…" : "다음 단계 실행"}
                primary
                onPress={() => void runNextStep()}
                disabled={busy || waiting || !nextStep || !sdks}
              />
              <Button
                label="대기 건너뛰기"
                onPress={() => setWaitUntil(null)}
                disabled={!waiting}
              />
              <Button
                label="저장하고 종료"
                onPress={() => void control("저장됨", () => recorder?.stop() ?? Promise.resolve())}
              />
            </View>
          </View>
        )}
        <View style={styles.wrap}>
          {scenarios.map((s) => (
            <Button
              key={s.id}
              label={`${s.id} (${s.minutes}분)`}
              onPress={() => {
                setWaitUntil(null);
                void control(`시작: ${s.id}`, () => recorder?.start(s.id) ?? Promise.resolve());
              }}
            />
          ))}
        </View>

        <Text style={styles.h2}>직접 호출</Text>
        <View style={styles.wrap}>
          {FREE_PLAY.map((b) => (
            <Button key={b.id} label={b.label} onPress={() => void free(b.id)} disabled={!sdks} />
          ))}
          <Button
            label="503 계속"
            onPress={() => void control("503 계속", () => recorder?.fail(503) ?? Promise.resolve())}
          />
          <Button
            label="복구"
            onPress={() => void control("복구", () => recorder?.recover() ?? Promise.resolve())}
          />
        </View>

        <Text style={styles.h2}>녹화기가 받은 요청 (최근)</Text>
        {(run?.recent ?? []).slice(0, 15).map((r) => (
          <Text
            key={r.seq}
            style={[styles.mono, r.status >= 200 && r.status < 300 ? null : styles.bad]}
          >
            #{r.seq} {r.sdk ?? "?"} {r.method} {r.path} {r.events ?? "-"}ev #{r.attempt} →{" "}
            {r.status || "끊음"} {r.names.join(",")}
          </Text>
        ))}

        <Text style={styles.h2}>앱 로그</Text>
        {log.map((entry) => (
          <Text key={entry.id} style={styles.mono}>
            {entry.line}
          </Text>
        ))}

        <Text style={styles.h2}>녹화기 주소 (바꾸면 앱 재시작)</Text>
        <TextInput
          style={styles.input}
          value={urlDraft}
          onChangeText={setUrlDraft}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="http://192.168.0.10:8787"
        />
        <View style={styles.row}>
          <Button
            label="저장"
            onPress={() =>
              void saveRecorderUrl(urlDraft).then(() => say("저장됨: 앱을 재시작하세요"))
            }
          />
          <Button
            label="자동으로"
            onPress={() =>
              void saveRecorderUrl(null).then(() => say("자동 주소: 앱을 재시작하세요"))
            }
          />
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  // No safe-area dependency: a fixed top inset clears the status bar and the notch.
  root: {
    flex: 1,
    backgroundColor: "#fff",
    paddingTop: Platform.OS === "ios" ? 54 : (StatusBar.currentHeight ?? 24),
  },
  content: { padding: 16, paddingBottom: 48 },
  title: { fontSize: 20, fontWeight: "700", marginBottom: 4 },
  h2: { fontSize: 16, fontWeight: "700", marginTop: 18, marginBottom: 6 },
  bold: { fontWeight: "700" },
  small: { fontSize: 12, color: "#444" },
  ok: { color: "#0a7d32" },
  bad: { color: "#b3261e" },
  wait: { color: "#8a5a00", fontWeight: "700", marginTop: 4 },
  card: { borderWidth: 1, borderColor: "#ddd", borderRadius: 8, padding: 10, marginBottom: 8 },
  step: { marginTop: 8, padding: 8, backgroundColor: "#f3f6ff", borderRadius: 6 },
  row: { flexDirection: "row", flexWrap: "wrap", marginTop: 8 },
  wrap: { flexDirection: "row", flexWrap: "wrap" },
  button: {
    borderWidth: 1,
    borderColor: "#888",
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginRight: 6,
    marginBottom: 6,
  },
  primary: { backgroundColor: "#1f4fd1", borderColor: "#1f4fd1" },
  disabled: { opacity: 0.4 },
  buttonText: { fontSize: 13 },
  primaryText: { color: "#fff", fontWeight: "700" },
  mono: { fontFamily: "Courier", fontSize: 11 },
  input: { borderWidth: 1, borderColor: "#aaa", borderRadius: 6, padding: 8 },
});
