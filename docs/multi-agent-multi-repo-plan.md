# Uygulama Planı — Multi-Agent, Multi-Repo + PR, Grok Ses Motoru

Bu plan `mamachi` deposunun mevcut kodu okunarak hazırlandı. Referans dosyalar:
[`docs/ARCHITECTURE.md`](ARCHITECTURE.md), [`CONTRIBUTING.md`](../CONTRIBUTING.md),
`packages/core/src/{controller,domain,coding-runner,ipc-server,daemon,workspace-guard,policy,voice-toolkit,voice-bridge}.ts`,
`packages/protocol/src/index.ts`, `apps/macos/Sources/Mamachi/AppModel.swift`.

---

## 0. Önce bilinmesi gerekenler

### 0.1 Mimarinin bu üç özelliği doğrudan kısıtlayan yerleri

| Kısıt | Nerede | Etkisi |
|---|---|---|
| **Tek global mutating slot** | `ControllerState.activeTaskId: string \| null` (`domain.ts:101`), `assertStateInvariants` (`domain.ts:490`), `applyEvent` `task.started` dalı (`domain.ts:213`) | İkinci bir agent'ı aynı anda çalıştırmak imkânsız; reducer `throw` eder |
| **Atomik devir** | `#finishTask` / `#cancel` sıradaki `task.started`'ı **aynı transaction'da** üretir (`controller.ts:835, 712`) | Zamanlayıcı yok; lane modeli bu atomikliği korumalı |
| **Tek workspace** | `MamachiIpcServer.#workspace: string` (`ipc-server.ts:161`), `executeCommand` içindeki `workspace_mismatch` reddi (`ipc-server.ts:326`) | Farklı repo'ya `task.submit` protokol öncesi reddediliyor |
| **Tek WorkspaceGuard** | `OmpRunner`/`ExternalCliRunner` içinde `#workspaceGuard = new WorkspaceGuard()` (`omp-runner.ts:92`, `external-cli-runner.ts:337`); `start(taskId, runId, repository)` tek task'a bağlı (`workspace-guard.ts`) | Paralel çalışma için guard **lane başına** olmak zorunda |
| **Tek aktif backend** | `CodingRunner.#activeBackend` (`coding-runner.ts:42`) ve `#runners: Record<CodingBackend, …>` tekil örnekler | Aynı anda iki backend/iki task sürülemez |
| **PR yok** | `policy.ts` `publicationPattern` `git push` + `gh release`'i yakalıyor, `gh pr create` yakalanmıyor; prompt'lar "do not commit, switch branches, publish" diyor (`external-cli-runner.ts:293`, `omp-runner.ts:356`) | PR akışı hem policy hem prompt hem izin tarafında yok |
| **Codegen kilidi** | `packages/protocol/test/generated-bindings.test.ts` 4 üretilmiş dosyada drift'i fail eder | Her şema değişikliğinde `bindings:generate` + 4 dosyanın commit'i zorunlu |

### 0.2 Beyan edilmiş non-goal çatışması — karar gerektirir

`README.md:102-105` şu ikisini **açık non-goal** ilan ediyor:

> "multiple simultaneous mutating jobs, automatic branches/commits/PRs"

Yani istenen iki ana özellik projenin yazılı tasarım duruşuyla çelişiyor. Plan bunu şu şekilde çözüyor,
başka türlü upstream'e girmesi mümkün değil:

1. Her ikisi de **varsayılan kapalı**, `RuntimeSettings` üzerinden açılan opt-in özellik olacak
   (`maxConcurrentAgents: 1`, `allowPublishEffects: false`).
2. Paralellik "aynı repo'da iki agent" değil, **repo başına en fazla bir mutating lane** olarak
   tanımlanacak — `WorkspaceGuard`'ın ağaç fingerprint modeli aynı ağaçta iki yazarı zaten güvenle
   taşıyamaz.
3. PR açma otomatik değil; **kabul edilmiş task'ın açıkça yetkilendirdiği bir effect** + mevcut
   fingerprint'e bağlı tek kullanımlık görsel onay kartı ile olacak. Yani "otomatik PR" değil,
   "talep edilmiş ve onaylanmış PR".
4. `README.md` non-goal listesi ve `docs/status.md` aynı PR'da güncellenecek.

---

## Faz 1 — Multi-agent (lane modeli)

> **Durum:** çekirdek tamamlandı. Lane kimliği repo yolundan türetiliyor, bu
> yüzden `lane.opened`/`lane.closed` event'lerine gerek kalmadı — plandan
> sapma, gerekçesi: daha az protokol yüzeyi, repo tekilliği yapısal olarak
> garanti. Ses adresleme (`list_agents`, brief atfı) da tamam.

**Fikir:** tek `activeTaskId` slotu yerine adlandırılmış **lane**'ler. Bir lane = bir eşzamanlı
mutating yürütme hattı = bir `WorkspaceGuard` + bir backend runner örneği. Task'lar submit anında
bir lane'e bağlanır (varsayılan: repo kimliğinden türeyen lane).

### 1.1 Protokol (`packages/protocol/src/index.ts`)

- `EventPayloadSchemas["task.started"]` ve `["task.resumed"]` payload'ına **opsiyonel** `laneId: {type:"string", minLength:1}` ekle.
  **`required`'a EKLEME.** Mevcut event log'da `laneId` yok; `required` yapılırsa `parseDomainEvent`
  replay'de eski satırları reddeder ve daemon açılmaz.
- Yeni event tipi: `lane.opened` / `lane.closed` payload'ları `{laneId, label, repositoryId, backend}`.
  Event sayısı 24 → 26.
- `cd packages/protocol && bun run bindings:generate`, 4 üretilmiş dosyayı commit et.

### 1.2 Reducer (`packages/core/src/domain.ts`)

- `ControllerState`: `activeTaskId: string | null` → `activeTaskIds: Map<laneId, taskId>`.
  Geriye dönük uyum için `snapshotState` çıktısına `activeTaskId` alanını **korunmuş şekilde**
  ekle (default lane'in değeri) — VS Code eklentisi ve Swift `AppModel` eski alanı okuyor.
- `applyEvent` `task.started`/`task.resumed`: `const laneId = event.payload.laneId ?? "default"`.
  Aynı lane doluysa `throw`, farklı lane doluysa **izin ver**.
- `TaskRecord`'a `laneId: string` ekle (`task.created` sırasında değil, `task.started` sırasında set edilir;
  submit anında bilinen bir `pendingLaneId` de tutulabilir).
- `queue: string[]` → lane'e göre filtrelenebilir kalsın; global sıra korunur, dispatch sırasında
  "bu lane için sıradaki uygun task" seçilir. Kuyruk önceliği (`fast` en sona) mevcut haliyle korunur.
- `assertStateInvariants`:
  - her lane'de en fazla bir aktif task;
  - bir task en fazla bir lane'de;
  - **repo tekilliği:** iki farklı lane aynı `repositoryId`'de aktif olamaz;
  - mevcut diğer invariant'lar (`activeRunId` çözülebilirliği, tek açık soru, `specHistory` senkronu) aynen korunur.

### 1.3 Controller (`packages/core/src/controller.ts`)

- `#submit`: slot boşluk kontrolü `if (!this.#state.activeTaskId)` → `#pickLaneFor(spec)` +
  `#laneIsFree(laneId)` + `activeLaneCount < settings.maxConcurrentAgents`.
- `#finishTask` / `#cancel`: `#startNextEvent` yerine `#startNextEventForLane(laneId)`; **atomiklik korunur**,
  terminal event ile sonraki `task.started` hâlâ aynı transaction'da.
- `authorizeToolCall`, `awaitUserInput`, `recordCoderSession`, `recordArtifact`,
  `reportWorkspaceConflict`, `#resume`, `#answerQuestion`, `#resolveApproval`, `#revise`:
  hepsinde `task.id !== this.#state.activeTaskId` kontrolü var →
  `this.#state.activeTaskIds.get(task.laneId) !== task.id` haline gelir. `controller.ts` içinde
  `activeTaskId`'ye **14 referans var** (satır 126, 175, 215, 348, 393, 439, 536, 555, 574, 600, 663,
  701, 757, 812) — hepsi elden geçmeli, yoksa ikinci lane'in tool'ları `invalid_state` alır.
- `recoverAfterRestart`: tek slot yerine tüm lane'ler üzerinde döngü; her biri için
  `run.interrupted` + `coder.recoveryBoundary` + `task.paused` üçlüsü **tek transaction'da**.

### 1.4 Runner katmanı (`packages/core/src/coding-runner.ts`)

- `CodingRunner` bir **lane yöneticisine** dönüşür:
  `#lanes: Map<laneId, { backend: CodingBackend, runners: Record<CodingBackend, CodingBackendRunner>, guard: WorkspaceGuard }>`.
- Lane, ilk `task.started` olayında lazily oluşturulur; `lane.closed`'da `dispose()` edilir.
- `OmpRunner` ve `ExternalCliRunner` zaten `options.workspaceGuard` kabul ediyor
  (`omp-runner.ts:68`, `external-cli-runner.ts:50`) — lane başına ayrı guard enjekte et. **Kod değişikliği
  gerektirmeyen tek yer burası; seam hazır.**
- `askCoder` / `steer` / `followUp` imzalarına lane çözümü: `taskId` → task → `laneId` → o lane'in runner'ı.
  (`#activeBackend` alanı tamamen kalkar.)
- `handleEvents`: event'i `event.taskId`'den çözülen lane'e yönlendirir; lane yoksa yaratır.

### 1.5 Ayarlar (`packages/core/src/model-router.ts`)

- `RuntimeSettings`'e `maxConcurrentAgents: number` (1–4, varsayılan **1**) ekle.
- `parseRuntimeSettings` **tam-şekil** doğrulayıcı: `expected` dizisine ekle, aralık kontrolü yaz
  (10 alan → 11). `settings.update` gönderen her istemci de güncellenmeli
  (`AppModel.swift`, `SettingsView.swift`), yoksa "unexpected fields" hatası alırlar.

### 1.6 Ses katmanı (`voice-toolkit.ts`, `voice-bridge.ts`)

Sesli model artık "tek bir agent"la değil, N agent'la konuşuyor; **adresleme** şart:

- `VoiceHostCallbacks`'e `getAgents?: () => readonly AgentSummary[]` ekle
  (`{laneId, label, repositoryId, backend, taskId, state}`).
- Yeni tool: `list_agents` (mutating değil).
- `submit_task` şemasına opsiyonel `laneId` ekle; verilmezse repo'dan türetilir.
- `get_task_status`, `ask_coder`, `control_task`, `manage_queue` çıktılarına lane/agent etiketi ekle.
- **Instructions güncellemesi** (`voice-toolkit.ts:93-113` bloğu): birden fazla agent aktifken
  brief'ler mutlaka hangi agent/repo olduğunu söylemeli; belirsizse tek soru sorulmalı.
- Brief kuyruğu (`VoiceBriefStore`): brief'e `laneId` + `repositoryId` alanı ekle ki uyanışta
  "hangi agent bitirdi" kaybolmasın. `voice_briefs` tablosu migration sistemi dışında kendi store'unda
  yaratılıyor — kolon eklerken bunu unutma.
- Tool sayısı 23 → 24; **cross-engine parity testleri** (`realtime-bridge.test.ts`, `cascade-bridge.test.ts`)
  bu sayıyı pinliyor, ikisini birden güncelle.

### 1.7 macOS (`apps/macos/Sources/Mamachi/`)

- `AppTypes.swift`: `TaskSummary`'ye `laneId`; yeni `AgentLane` modeli.
- `AppModel.swift`: `handle(_:)`'a `lane.opened` / `lane.closed` case'leri; `activeTaskId` tek alanından
  `activeAgents: [AgentLane]`'e geçiş.
- `TaskDrawerView.swift`: task listesi lane'e göre gruplanır; her lane başlığında repo + backend + durum.
- `VoicePillView.swift` / `OverlayView.swift`: "N agent çalışıyor" göstergesi; tek agent'ta görsel aynen kalır.
- `SettingsView.swift`: `maxConcurrentAgents` stepper'ı.

### 1.8 Testler

- `controller.test.ts`: iki lane paralel başlar; aynı repo'da ikinci lane **reddedilir**;
  `maxConcurrentAgents=1` iken davranış bugünküyle **bit-bit aynı** (regresyon kilidi).
- `domain.test` benzeri invariant testi: `laneId` olmayan eski event'ler `"default"` lane'e düşer (replay uyumu).
- `coding-runner` testi: iki lane'in guard'ları birbirinin dosya baseline'ını görmez.
- `omp-runner.test.ts` / `external-cli-runner.test.ts` mevcut haliyle geçmeli.

---

## Faz 2 — Multi-repo

> **Durum:** Faz 2 tamamlandı. 2.1–2.4 (`workspace-registry.ts`, migration v3,
> IPC kayıt istekleri, sınır kontrolleri, editör yönlendirmesi,
> `MAMACHI_WORKSPACES`), 2.5 (`spec.groupId`, `submit_multi_repo_task`,
> `get_group_status`, `GroupFacts`), 2.6 (macOS depo listesi, menü çubuğu
> seçici, drawer repo etiketleri ve grup kartı).

### 2.1 Workspace kaydı (`packages/core/src/ipc-server.ts`)

- `#workspace: string` → `#workspaces: Map<string, WorkspaceRecord>` + `#focused: string`.
- `IpcServerOptions.initialWorkspace` → `initialWorkspaces?: string[]` (tekil alan geriye dönük korunur).
- Yeni IPC istekleri: `workspace.add`, `workspace.remove`, `workspace.list`.
  **Üç yeri birden düzenle** (`ARCHITECTURE §10`): `RequestEnvelope` union'ı (`ipc-server.ts:36`),
  `parseRequest` içindeki `supported` seti (`ipc-server.ts:121`), ve `#dispatch` (`ipc-server.ts:479`).
  Üçünden biri eksikse istek sessizce reddedilir.
- `workspace.select` artık "değiştir" değil "odakla"; kayıtta yoksa ekler.
- Sınır kontrolleri — hepsi tekil `#workspace` karşılaştırması yapıyor, **kayıt kümesine** çevrilecek:
  - `executeCommand` `workspace_mismatch` (`ipc-server.ts:326`)
  - `attachment_mismatch` — attachment zaten `command.payload.repositoryId` ile karşılaştırılıyor, **doğru**, dokunma
  - `editor.state` doğrulaması (`ipc-server.ts:531`)
  - `#captureContextPayload` (`ipc-server.ts:705`)
  - `captureScreenshotContext` — `this.#workspace` kullanıyor, **repoId parametresi al** (`ipc-server.ts:265`)
  - `forgetFact(memoryId, this.#workspace)` (`ipc-server.ts:291`)
- `server.ready` / `state.get` / `state.snapshot` payload'larına `workspaces: string[]` + `focused: string` ekle;
  `workspace` alanı geriye dönük uyum için kalır.

### 2.2 Kalıcılık

- Migration v2, `projects` tablosunu **yaratıyor ama kimse yazmıyor** (`ARCHITECTURE §4.6`).
  Kayıtlı repo listesi için bu tabloyu kullan — yeni tablo açmaya gerek yok.
  Yeni kolon gerekiyorsa **uygulanmış migration'ı düzenleme**, `{version: 3, sql}` ekle.
- Repo yolları hassas veri sayılmıyor (path'ler zaten `events.project_id`'de şifresiz), aynı politikayı koru.

### 2.3 Editör bağlamı çoklu pencere

- `EditorContextRequestBroker.request(...)` şu an **tüm** client'lara soruyor (`ipc-server.ts:298`).
  Çoklu repo'da her VS Code penceresi farklı workspace bildirir → istek **hedef repo'nun** client'larına
  yönlendirilmeli. Broker'a `workspace` filtresi ekle, client → workspace eşlemesini `editor.state` /
  `workspace.focus` mesajlarından tut.
- `apps/vscode/src/realtime-client.ts` tarafında değişiklik gerekmez (zaten kendi workspace'ini bildiriyor);
  ama `realtime-client.test.ts`'teki kontrat testleri gözden geçirilmeli.

### 2.4 daemon.ts

- `MAMACHI_WORKSPACES` (`:` ayraçlı liste) env değişkeni; `.env.example`'a ekle.
- `getAvailableWorkspaces: () => [daemon.workspace]` (`daemon.ts:207`) → gerçek kayıt listesi.
  `get_workspace view:"available"` tool'u zaten bu callback'i okuyor (`voice-toolkit.ts:477`) — tool
  değişmeden çalışır hale gelir.
- Connection descriptor'a `workspaces` dizisi ekle.

### 2.5 Çoklu-repo görev grubu (campaign)

Tek bir sesli istekten N repo'ya iş dağıtmak için:

- `TaskSpecSchema`'ya **opsiyonel** `groupId: {type:"string"}` ekle — `required`'a ekleme
  (aynı replay gerekçesi; alternatif olarak `coder.sessionBound` için yazılmış
  `EventStore.#migrateLegacyCodingSessions` tarzı bir repair pass yazılabilir, ama gereksiz risk).
- Yeni voice tool: `submit_multi_repo_task({repositories[], objective, acceptanceCriteria, constraints, codingProfileId})`
  → her repo için bir `task.submit`, hepsi aynı `groupId` ile. Kısmi başarı raporlanır
  (`{submitted: [...], rejected: [...]}`), sessizce yutulmaz.
- `FactProjector`'a grup toplaması: `groupId` başına birleşik faz/doğrulama durumu.
  **`recordToolEvidence` + `validateCompletion` + `FactProjector` üçlüsü lockstep** kuralı burada
  geçerli değil (yeni evidence sınıfı yok), sadece projeksiyon eklenir.
- Brief: "3 repo'dan 2'si tamamlandı, biri doğrulama bekliyor" tek cümlede.

### 2.6 macOS

- `AppModel.workspace: String` → `workspaces: [WorkspaceRecord]` + `focusedWorkspace`.
  `UserDefaults` anahtarı `"workspace"` (`AppModel.swift:193`) → `"workspaces"`, tek değerden dizi
  geçişi için migration.
- `selectWorkspace()` paneli (`AppModel.swift:562`) çoklu seçime açılır (`allowsMultipleSelection`).
- Drawer'da repo filtresi/sekmesi.

---

## Faz 3 — PR açma

> **Durum:** tamamlandı. `spec.effects`, policy'ye PR basamağı + **trunk push
> ve merge için sert ret**, effect'e bağlı prompt, `pull_request` kanıt sınıfı
> ve `FactProjector.pullRequests`.

### 3.1 Effect modeli (protokol)

Bugün commit yetkisi **regex ile** çıkarılıyor: `taskAllowsGitMetadataWrite`
(`external-cli-runner.ts:234-243`) objective/acceptance metninde "commit|stage" arıyor. Bu PR için
yeterince denetlenebilir değil. Yerine:

- `TaskSpecSchema`'ya opsiyonel `effects: {type:"array", items:{enum:["commit","branch","push","pull_request"]}, uniqueItems:true}`.
- `taskAllowsGitMetadataWrite` → `taskAuthorizesEffect(task, effect)`; mevcut regex **geri uyum yolu olarak**
  korunur (`effects` yoksa eski davranış), böylece mevcut testler kırılmaz.

### 3.2 Policy (`packages/core/src/policy.ts`)

- `publicationPattern`'a `gh\s+pr\s+(?:create|edit|ready|merge)` ekle. **`merge` ayrı ele alınmalı** —
  merge'i `visual_approval` yerine `reject` yapmayı öner (kullanıcı kendi merge etsin).
- Sıra kritik: ladder **first-match**. Yeni desen 4. basamağa (external_publication) girmeli,
  6. basamaktaki `destructiveGitPattern`'dan **önce** — `git push` zaten 4'te yakalanıyor, `gh pr` de orada dursun.
- `policy.test.ts`: `gh pr create` → `visual_approval/external_publication`, `gh pr merge` → `reject`,
  ve ladder sırasının bozulmadığını doğrulayan mevcut testler.
- Not: onay kartı zaten **argüman fingerprint'ine + task revision'a bağlı ve tek kullanımlık**
  (`controller.ts:219-330`). PR akışı bu mekanizmayı olduğu gibi kullanır; yeni bir onay tipi gerekmez.

### 3.3 Runner promptları ve sandbox

- `external-cli-runner.ts:293` ve `omp-runner.ts:356` promptlarındaki "do not commit, switch branches,
  publish" cümlesi effect'e göre koşullanır. PR yetkisi varsa:
  - `.git` yazma izni zaten koşullu veriliyor (`--add-dir <repo>/.git`, `external-cli-runner.ts:779`) —
    aynı koşula `push`/`pull_request` effect'ini ekle.
  - Prompt: "feature branch aç, commit'le, push et, `gh pr create` ile PR aç, PR URL'ini özetle döndür.
    Base branch'e doğrudan push etme."
- **Branch koruması:** `git push` hedefinin default branch olmadığını policy seviyesinde kontrol et
  (yeni bir rung ya da `assessToolCall` içinde argüman incelemesi). Bu, "yanlışlıkla main'e push" için
  tek gerçek savunma.

### 3.4 Evidence ve brief

- `ArtifactStore.recordToolEvidence` sınıflandırmasına `pull_request` türü ekle
  (çıktıda `https://github.com/.../pull/\d+` yakalanırsa).
- **Lockstep kuralı:** `recordToolEvidence` + `validateCompletion` + `FactProjector` üçü birlikte
  değişir (`ARCHITECTURE §10`). `validateCompletion`'ın "dosya değiştiyse sonrasında başarılı doğrulama"
  şartı **gevşetilmemeli**; PR evidence'ı doğrulama yerine geçmez.
- `FactProjector` çıktısına `pullRequests: [{repositoryId, url}]`; brief ve drawer bunu gösterir.
- macOS: `TaskArtifactViews.swift`'e PR satırı + tıklanabilir link.

### 3.5 Ses tarafı

- Yeni tool **eklememeyi** tercih et: `submit_task`'ın `constraints`/yeni `effects` alanı üzerinden
  talep edilsin ("...ve PR aç" → `effects: ["branch","commit","push","pull_request"]`).
- Instructions'a: PR yetkisi istendiğinde model **onay almadan** submit etmez; brief'te PR URL'i okunur.
- Alternatif (opsiyonel): mevcut `propose_task_change` üzerinden effect yükseltme — revision + onay
  makinesini yeniden kullanır, yeni tool gerektirmez.

---

## Faz 4 — Grok speech-to-speech (bonus)

> **Durum:** tamamlandı — ama plandaki iki varyanttan **hiçbiri** değil.
> docs.x.ai doğrulandı: xAI Voice Agent OpenAI Realtime protokolünü konuşuyor,
> yani yeni bir bridge yerine mevcut `RealtimeBridge` farklı bir host'a
> yönlendirildi.

`CONTRIBUTING.md` "Extension lane 2" adımlarını birebir izler. `voice-bridge.ts` saf kontrat;
iki motor da 23 tool'u `createVoiceToolkit`'ten kurar.

1. `voice-bridge.ts:17` → `voiceEngines = ["realtime", "cascade", "grok"]`.
   `parseRuntimeSettings` doğrulamayı buradan türettiği için ayrıca dokunmak gerekmez.
2. `packages/core/src/grok-bridge.ts` → `class GrokBridge implements VoiceBridge` (12 üye).
3. `GrokBridgeOptions extends VoiceHostCallbacks`: `emitAudio`, `createToolkit: VoiceToolkitFactory`,
   `xaiApiKey`, ve **endpoint override alanları test seam'i olarak** (cascade'de `responsesEndpoint`/
   `sttEndpoint`/`ttsEndpoint` ne işe yarıyorsa aynısı).
4. Toolkit **constructor'da bir kez** `createVoiceToolkit` ile kurulur; tool yüzeyi elle yazılmaz.
5. `daemon.ts`: `activeVoice()` (`daemon.ts:83`) üçlü dallanmaya çıkar; `onSettingsUpdate` içindeki
   engine-switch dalı (`daemon.ts:175`) yeni motoru da retire/kurar; `MAMACHI_XAI_API_KEY` okunur ve
   **`process.env`'den silinir** (`daemon.ts:52-59` bloğuna ekle) — aksi halde `ExternalCliRunner`
   tüm env'i child'a kopyalıyor.
6. macOS: `KeychainStore.swift`'e xAI anahtarı, `SettingsView.swift`'e motor seçimi,
   `Onboarding.swift`'e opsiyonel kimlik adımı.

**İki olası varyant** — xAI'nin sunduğu API yüzeyine göre karar verilir, ikisi de bu kontrata sığar:

| Varyant | Model alınacak dosya | Barge-in kesme stratejisi |
|---|---|---|
| Gerçek duplex realtime WS (speech-to-speech) | `realtime-bridge.ts` | Sağlayıcıya `truncate` + uygulamanın bildirdiği `PlaybackCursor` |
| STT → LLM → TTS zinciri | `cascade-bridge.ts` | Yerel: TTS karakter hizalamasını mutlak zaman çizgisine biriktir (cascade'deki yöntem) |

> Dürüst not: xAI ses API'sinin tam yüzeyi (duplex mi, hangi ses formatı, tool-calling şekli)
> uygulamadan önce güncel dokümandan doğrulanmalı. Plan her iki varyantı da taşıyacak şekilde yazıldı;
> `voice-bridge.ts` kontratı ikisinde de değişmiyor.

7. Testler: `packages/core/test/grok-bridge.test.ts`, `cascade-bridge.test.ts` yapısını kopyala
   (mock sağlayıcı sunucuları, turn döngüsü, tool round-trip, kesme, text mode, brief, hata taksonomisi)
   + **cross-engine tool parity assertion**'ını ekle, yoksa bir motor sessizce tool düşürebilir.

---

## Sıra, bağımlılıklar, efor

```
Faz 2 (multi-repo)  ──┐
                      ├──> Faz 1 (lane) ──> Faz 3 (PR)
Faz 4 (Grok) ─────────┘  (bağımsız, paralel gidebilir)
```

Multi-repo **önce** yapılmalı: lane modelinin doğal ayrım ekseni repo. Tek repo üzerinde lane
tasarlanırsa "aynı ağaçta iki yazar" problemine girilir ve `WorkspaceGuard` yeniden yazılmak zorunda kalır.

| Faz | Kapsam | Tahmin |
|---|---|---|
| 2 — multi-repo | ipc-server kayıt, broker filtresi, projects tablosu, macOS UI, campaign | 3–5 gün |
| 1 — lane | protokol+reducer+controller (14 referans), runner lane yönetimi, voice adresleme, macOS | 5–8 gün |
| 3 — PR | effects alanı, policy rung, prompt, evidence, branch koruması | 2–3 gün |
| 4 — Grok | yeni bridge + testler + macOS ayar/anahtar | 2–4 gün |

---

## Kabul kriterleri ve test kapısı

Her PR için (`CONTRIBUTING.md`):

```bash
bun run check
```

(= `typecheck` + `version:check` + `bun test` + `protocol:check` + `swift test`)

Ek olarak fazlara özgü kabul:

- **Regresyon kilidi:** `maxConcurrentAgents = 1` ve tek repo kayıtlıyken davranış bugünküyle aynı.
  Mevcut 134 Bun + 48 Swift testi **değiştirilmeden** geçmeli. Geçmiyorsa tasarım yanlış, test değil.
- **Replay uyumu:** `laneId`/`groupId`/`effects` içermeyen eski bir `.sqlite` dosyası hatasız replay olur.
  Bunun için gerçek bir eski DB ile manuel doğrulama yap; `parseDomainEvent` `additionalProperties:false`
  olduğu için bu en olası kırılma noktası.
- **İzolasyon:** iki lane paralel çalışırken A'nın `WorkspaceGuard` baseline'ı B'nin dosya
  değişikliklerini kendi evidence'ına yazmaz.
- **Policy:** `gh pr create` onay kartı üretir; onay **tek kullanımlıktır** ve argüman değişirse
  fingerprint değiştiği için yeniden onay ister.
- **Tool parity:** üç motor da aynı tool listesini yayınlar.
- **Kimlik sızıntısı yok:** `MAMACHI_XAI_API_KEY` child process env'inde görünmez.

## Dokümantasyon borcu (aynı PR'larda)

- `README.md:102-105` non-goal listesi — paralel iş ve PR maddeleri "opt-in" olarak yeniden yazılır.
- `docs/status.md` — "Implemented" ve "Not implemented" matrisleri.
- `docs/ARCHITECTURE.md` §4.5 (tek slot), §4.8 (IPC istek listesi 15 → 18), §5.2 (dispatch), §6
  (motor sayısı), §11 (kapatılan boşluklar silinir).
- `.env.example` — `MAMACHI_WORKSPACES`, `MAMACHI_XAI_API_KEY`.
