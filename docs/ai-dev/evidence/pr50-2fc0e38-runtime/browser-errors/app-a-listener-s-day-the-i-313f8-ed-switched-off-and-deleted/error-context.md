# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: app.spec.ts >> a listener's day >> the imported history can be looked through, narrowed, switched off and deleted
- Location: e2e/app.spec.ts:743:2

# Error details

```
Error: expect(locator).toContainText(expected) failed

Locator: locator('.selection__item').filter({ hasText: 'Probeband Ost' })
Expected substring: "zählt"
Error: strict mode violation: locator('.selection__item').filter({ hasText: 'Probeband Ost' }) resolved to 2 elements:
    1) <li class="row selection__item">…</li> aka getByText('Auswahl 1Probeband Ostzählt 6 von 6 Wiedergaben · zuletzt 7. Juni 2022Ausschlie')
    2) <li class="row selection__item">…</li> aka getByRole('listitem').filter({ hasText: 'Auswahl 3Probeband Ostzählt 2' })

Call log:
  - Expect "toContainText" locator('.selection__item').filter({ hasText: 'Probeband Ost' }) with timeout 15000ms
  - waiting for locator('.selection__item').filter({ hasText: 'Probeband Ost' })

```

# Page snapshot

```yaml
- generic [ref=f3e3]:
  - link "Zum Inhalt" [ref=f3e4] [cursor=pointer]:
    - /url: "#content"
  - banner [ref=f3e5]:
    - link "true-shuffle" [ref=f3e6] [cursor=pointer]:
      - /url: /
  - main [ref=f3e15]:
    - generic [ref=f3e16]:
      - generic [ref=f3e17]:
        - button "Zurück" [ref=f3e18] [cursor=pointer]
        - heading "Hörverlauf auswählen" [level=1] [ref=f3e21]
        - paragraph [ref=f3e22]: Was aus deinem Spotify-Import für dein Profil und neue Empfehlungen zählt.
      - region [ref=f3e23]:
        - heading "Dein Import" [level=2] [ref=f3e25]
        - generic [ref=f3e26]:
          - paragraph [ref=f3e27]: "13 Wiedergaben einzeln gespeichert, 2. Januar 2022 bis 3. Februar 2023; 3 Songs insgesamt. 1 Wiedergabe kürzer als 30 Sekunden oder gleich nach einem Start übersprungen: zählt für nichts."
          - paragraph [ref=f3e28]:
            - strong [ref=f3e29]: "Jetzt in Kraft:"
            - text: 12 von 12 Wiedergaben zählen, aus 3 von 3 Songs.
          - paragraph [ref=f3e30]: "Bisher nie geändert: alles zählt."
          - button "Import ausschalten" [ref=f3e32] [cursor=pointer]
          - paragraph [ref=f3e33]: Daten und Regeln bleiben. Live gezählte Songs, Bewertungen und Herzen zählen weiter.
      - region [ref=f3e34]:
        - heading "Regeln" [level=2] [ref=f3e36]
        - paragraph [ref=f3e37]: Ausschließen nimmt nur importierte Wiedergaben aus der Rechnung. Der Song bleibt spielbar.
        - group [ref=f3e38]:
          - generic "So greifen die Regeln" [ref=f3e39] [cursor=pointer]
        - paragraph [ref=f3e40]: "Keine Regeln: alles aus dem Import zählt."
        - group "Zeitraum ausschließen" [ref=f3e42]:
          - generic [ref=f3e44]:
            - generic [ref=f3e45]:
              - generic [ref=f3e46]: Von
              - textbox "Von" [ref=f3e47]
            - generic [ref=f3e48]:
              - generic [ref=f3e49]: Bis
              - textbox "Bis" [ref=f3e50]
          - paragraph [ref=f3e51]: Ganze Tage, beide eingeschlossen.
          - button "Zeitraum hinzufügen" [disabled] [ref=f3e52]
      - region [ref=f3e53]:
        - heading "Prüfen und übernehmen" [level=2] [ref=f3e55]
        - status [ref=f3e56]:
          - paragraph [ref=f3e57]:
            - strong [ref=f3e58]: "Mit deinem Entwurf:"
            - text: 12 von 12 Wiedergaben zählen, aus 3 von 3 Songs.
          - paragraph [ref=f3e59]:
            - strong [ref=f3e60]: "Jetzt in Kraft:"
            - text: 12 von 12 Wiedergaben zählen, aus 3 von 3 Songs.
        - generic [ref=f3e61]:
          - button "Entwurf verwerfen" [disabled] [ref=f3e62]
          - button "Auswahl übernehmen" [disabled] [ref=f3e63]
        - paragraph [ref=f3e64]: Keine Änderungen.
      - region [ref=f3e65]:
        - heading "Durchsehen" [level=2] [ref=f3e67]
        - paragraph [ref=f3e68]: Suchen und Sortieren ändert nichts. Ausschließen gilt erst nach „Auswahl übernehmen“.
        - generic [ref=f3e69]:
          - generic [ref=f3e70]:
            - generic [ref=f3e71]: Song, Künstler oder Album
            - searchbox "Song, Künstler oder Album" [active] [ref=f3e72]: Probeband Ost
          - generic [ref=f3e73]:
            - generic [ref=f3e74]: Gruppieren
            - combobox "Gruppieren" [ref=f3e75]:
              - option "Songs"
              - option "Künstler" [selected]
          - generic [ref=f3e76]:
            - generic [ref=f3e77]: Zeigen
            - combobox "Zeigen" [ref=f3e78]:
              - option "Alle" [selected]
              - option "Zählt"
              - option "Zählt teilweise"
              - option "Ausgeschlossen"
              - option "Ohne Wirkung"
          - generic [ref=f3e79]:
            - generic [ref=f3e80]: Sortieren
            - combobox "Sortieren" [ref=f3e81]:
              - option "Meistgehört" [selected]
              - option "Zuletzt gehört"
              - option "Name"
        - status [ref=f3e82]: 1–1 von 1. Status nach deinem Entwurf.
        - list [ref=f3e83]:
          - listitem [ref=f3e84]:
            - generic [ref=f3e85]:
              - generic [ref=f3e86]: Probeband Ost
              - generic [ref=f3e87]: 2 Songs
              - generic [ref=f3e88]:
                - generic [ref=f3e89]: zählt
                - text: 8 von 8 Wiedergaben · zuletzt 3. Februar 2023
            - 'button "Ausschließen: Probeband Ost" [ref=f3e90] [cursor=pointer]': Ausschließen
      - region [ref=f3e91]:
        - heading "In deinen Playlists" [level=2] [ref=f3e93]
        - paragraph [ref=f3e94]: In wie vielen deiner eigenen Playlists ein Song steht. Ändert keine Gewichtung.
        - status [ref=f3e95]:
          - paragraph [ref=f3e96]: Noch nicht gezählt.
        - button "Jetzt zählen" [ref=f3e97] [cursor=pointer]
        - paragraph [ref=f3e98]: Liest deine Playlists bei Spotify; das kann dauern.
        - group [ref=f3e99]:
          - generic "Was gezählt wird" [ref=f3e100] [cursor=pointer]
      - region [ref=f3e101]:
        - heading "Import löschen" [level=2] [ref=f3e103]
        - button "Import löschen …" [ref=f3e104] [cursor=pointer]
  - navigation "Hauptnavigation" [ref=f3e105]:
    - link "Jetzt" [ref=f3e106] [cursor=pointer]:
      - /url: /
    - link "Kassetten" [ref=f3e110] [cursor=pointer]:
      - /url: /sender
    - link "Verlauf" [ref=f3e113] [cursor=pointer]:
      - /url: /verlauf
    - link "Mehr" [ref=f3e118] [cursor=pointer]:
      - /url: /mehr
```

# Test source

```ts
  692 | 		await expect(page.getByRole("button", { name: "Übernehmen" })).toHaveCount(0);
  693 | 		expect(sent).toEqual([]);
  694 | 	});
  695 | 
  696 | 	test("a Hörprofil that could not be saved says so and is sent again alone", async ({ page }) => {
  697 | 		await signIn(page);
  698 | 		await page.goto("/import");
  699 | 		const imports: string[] = [];
  700 | 		page.on("request", (r) => {
  701 | 			if (r.url().includes("/api/history/import")) imports.push(r.url());
  702 | 		});
  703 | 		let refuse = true;
  704 | 		await page.route(/\/api\/history\/listens$/, (route) => {
  705 | 			if (!refuse) return route.continue();
  706 | 			refuse = false;
  707 | 			return route.fulfill({
  708 | 				status: 503,
  709 | 				contentType: "application/json",
  710 | 				body: JSON.stringify({ error: { code: "busy", message: "Gerade nicht erreichbar." } }),
  711 | 			});
  712 | 		});
  713 | 		const plays = Array.from({ length: 12 }, (_, i) => ({
  714 | 			ts: new Date(Date.UTC(2023, i, 3, 20)).toISOString(),
  715 | 			ms_played: 200_000,
  716 | 			spotify_track_uri: `spotify:track:${String(i % 4).padStart(22, "S")}`,
  717 | 			master_metadata_track_name: `Alter Song ${i % 4}`,
  718 | 			master_metadata_album_artist_name: "Glasfabrik",
  719 | 		}));
  720 | 		await page.locator('input[type="file"]').setInputFiles({
  721 | 			name: "Streaming_History_Audio_2023.json",
  722 | 			mimeType: "application/json",
  723 | 			buffer: Buffer.from(JSON.stringify(plays)),
  724 | 		});
  725 | 		await page.getByRole("button", { name: "Übernehmen" }).click();
  726 | 		await expect(
  727 | 			page.getByRole("heading", { name: "Übernommen. Das ist jetzt anders:" }),
  728 | 		).toBeVisible();
  729 | 		await expect(page.getByRole("alert")).toContainText(
  730 | 			"Das Hörprofil wurde nicht gespeichert: Gerade nicht erreichbar.",
  731 | 		);
  732 | 		await expect(page.getByRole("link", { name: "Dein Hörprofil ansehen" })).toHaveCount(0);
  733 | 		expect(imports).toHaveLength(1);
  734 | 		await page.getByRole("button", { name: "Hörprofil erneut speichern" }).click();
  735 | 		await page.getByRole("link", { name: "Dein Hörprofil ansehen" }).click();
  736 | 		await page.getByRole("radio", { name: "Alles" }).check();
  737 | 		await expect(page.getByRole("region", { name: "Am meisten gehört" })).toContainText(
  738 | 			"Glasfabrik",
  739 | 		);
  740 | 		expect(imports).toHaveLength(1);
  741 | 	});
  742 | 
  743 | 	test("the imported history can be looked through, narrowed, switched off and deleted", async ({
  744 | 		page,
  745 | 	}) => {
  746 | 		await signIn(page);
  747 | 		await page.goto("/import");
  748 | 		// Synthetic plays: one artist's songs in 2022 and 2023, another's in 2022.
  749 | 		const at = (y: number, i: number) => new Date(Date.UTC(y, i % 12, 2 + i, 18)).toISOString();
  750 | 		const song = (n: string, artist: string, ts: string) => ({
  751 | 			ts,
  752 | 			ms_played: 200_000,
  753 | 			spotify_track_uri: `spotify:track:${n.padStart(22, "W")}`,
  754 | 			master_metadata_track_name: `Auswahl ${n}`,
  755 | 			master_metadata_album_artist_name: artist,
  756 | 		});
  757 | 		const plays = [
  758 | 			...Array.from({ length: 6 }, (_, i) => song("1", "Probeband Ost", at(2022, i))),
  759 | 			...Array.from({ length: 4 }, (_, i) => song("2", "Probeband West", at(2022, i + 6))),
  760 | 			...Array.from({ length: 2 }, (_, i) => song("3", "Probeband Ost", at(2023, i))),
  761 | 			// Under 30 seconds and not skipped: kept, shown, counted for nothing.
  762 | 			{ ...song("4", "Kiesel", at(2023, 5)), ms_played: 4000 },
  763 | 		];
  764 | 		await page.locator('input[type="file"]').setInputFiles({
  765 | 			name: "Streaming_History_Audio_2022.json",
  766 | 			mimeType: "application/json",
  767 | 			buffer: Buffer.from(JSON.stringify(plays)),
  768 | 		});
  769 | 		await page.getByRole("button", { name: "Übernehmen" }).click();
  770 | 		await expect(page.getByRole("link", { name: "Dein Hörprofil ansehen" })).toBeVisible();
  771 | 		const api = async () =>
  772 | 			(await (await page.request.get("/api/history/selection")).json()) as {
  773 | 				revision: number;
  774 | 				selection: { enabled: boolean; rules: unknown[] };
  775 | 				counts: { plays: number; includedPlays: number } | null;
  776 | 				dataset: { hasImport: boolean; key: string };
  777 | 			};
  778 | 
  779 | 		await page.goto("/mehr");
  780 | 		await page.getByRole("link", { name: /Hörverlauf auswählen/ }).click();
  781 | 		await expect(
  782 | 			page.getByRole("heading", { name: "Hörverlauf auswählen", level: 1 }),
  783 | 		).toBeVisible();
  784 | 		await expect(page.getByText("12 von 12 Wiedergaben zählen").first()).toBeVisible();
  785 | 		await expect(page.getByText(/1 Wiedergabe kürzer als 30 Sekunden/)).toBeVisible();
  786 | 		await checkPage(page, "Auswahl");
  787 | 
  788 | 		// Looking: a search and a grouping change nothing.
  789 | 		await page.getByLabel("Song, Künstler oder Album").fill("Probeband Ost");
  790 | 		await page.getByLabel("Gruppieren").selectOption("artist");
  791 | 		const row = page.locator(".selection__item", { hasText: "Probeband Ost" });
> 792 | 		await expect(row).toContainText("zählt");
      |                     ^ Error: expect(locator).toContainText(expected) failed
  793 | 		await expect(row).toContainText("8 von 8 Wiedergaben");
  794 | 		expect((await api()).revision).toBe(0);
  795 | 
  796 | 		// Drafting: a preview of the new draft that fails leaves nothing to take over.
  797 | 		let failPreview = true;
  798 | 		await page.route(/\/api\/history\/selection\/preview$/, (route) =>
  799 | 			failPreview
  800 | 				? route.fulfill({
  801 | 						status: 503,
  802 | 						contentType: "application/json",
  803 | 						body: JSON.stringify({ error: { code: "busy", message: "Gerade nicht erreichbar." } }),
  804 | 					})
  805 | 				: route.continue(),
  806 | 		);
  807 | 		await page.getByRole("button", { name: "Ausschließen: Probeband Ost" }).click();
  808 | 		await expect(page.getByText("Künstler „Probeband Ost“ ausgeschlossen")).toBeVisible();
  809 | 		await expect(
  810 | 			page.getByRole("alert").filter({ hasText: "Zählen nicht möglich: Gerade nicht erreichbar." }),
  811 | 		).toBeVisible();
  812 | 		await expect(page.locator(".notice", { hasText: "Mit deinem Entwurf:" })).toHaveCount(0);
  813 | 		await expect(page.getByRole("button", { name: "Auswahl übernehmen" })).toBeDisabled();
  814 | 		// The preview works again (a new look of the same draft): now it can be taken over.
  815 | 		failPreview = false;
  816 | 		await page.getByLabel("Sortieren").selectOption("name");
  817 | 		await expect(page.getByRole("button", { name: "Auswahl übernehmen" })).toBeEnabled();
  818 | 
  819 | 		// Answers in reverse order: the newest search stays on screen.
  820 | 		let release = () => {};
  821 | 		const gate = new Promise<void>((r) => {
  822 | 			release = r;
  823 | 		});
  824 | 		let seenFirst = () => {};
  825 | 		const seen = new Promise<void>((r) => {
  826 | 			seenFirst = r;
  827 | 		});
  828 | 		await page.route(/\/api\/history\/selection\/preview$/, async (route) => {
  829 | 			if ((route.request().postDataJSON() as { query: { q: string } }).query.q === "Probeband W") {
  830 | 				seenFirst();
  831 | 				await gate;
  832 | 			}
  833 | 			await route.fallback();
  834 | 		});
  835 | 		const search = page.getByLabel("Song, Künstler oder Album");
  836 | 		await search.fill("Probeband W");
  837 | 		await seen;
  838 | 		await search.fill("Probeband Ost");
  839 | 		await expect(row).toBeVisible();
  840 | 		const late = page.waitForResponse(
  841 | 			(r) =>
  842 | 				r.url().includes("/selection/preview") &&
  843 | 				(r.request().postDataJSON() as { query: { q: string } }).query.q === "Probeband W",
  844 | 		);
  845 | 		release();
  846 | 		await late;
  847 | 		await expect(page.locator(".selection__items").first()).toContainText("Probeband Ost");
  848 | 		await expect(page.locator(".selection__items").first()).not.toContainText("Probeband West");
  849 | 
  850 | 		// The preview shows the effect before anything is taken over.
  851 | 		await expect(page.locator(".notice", { hasText: "Mit deinem Entwurf:" })).toContainText(
  852 | 			"4 von 12 Wiedergaben zählen",
  853 | 		);
  854 | 		await expect(row).toContainText("ausgeschlossen");
  855 | 		expect((await api()).revision).toBe(0);
  856 | 
  857 | 		// A failure does not pretend to have taken it over.
  858 | 		let fail = true;
  859 | 		await page.route(/\/api\/history\/selection$/, (route) => {
  860 | 			if (route.request().method() !== "POST" || !fail) return route.continue();
  861 | 			fail = false;
  862 | 			return route.fulfill({
  863 | 				status: 500,
  864 | 				contentType: "application/json",
  865 | 				body: JSON.stringify({ error: { code: "selection_failed", message: "Rechenfehler." } }),
  866 | 			});
  867 | 		});
  868 | 		await page.getByRole("button", { name: "Auswahl übernehmen" }).click();
  869 | 		await expect(page.getByRole("alert")).toContainText("Nicht übernommen: Rechenfehler.");
  870 | 		expect((await api()).revision).toBe(0);
  871 | 
  872 | 		await page.getByRole("button", { name: "Auswahl übernehmen" }).click();
  873 | 		await expect(
  874 | 			page.getByRole("status").filter({ hasText: "Übernommen (Stand 1)" }),
  875 | 		).toBeVisible();
  876 | 		expect(await api()).toMatchObject({ revision: 1, counts: { plays: 12, includedPlays: 4 } });
  877 | 
  878 | 		// The Hörprofil follows: the excluded artist's imported plays are gone from it.
  879 | 		const profile = (await (await page.request.get("/api/profile?tz=Europe%2FBerlin")).json()) as {
  880 | 			topArtists: { name: string }[];
  881 | 		};
  882 | 		expect(profile.topArtists.map((a) => a.name)).toContain("Probeband West");
  883 | 		expect(profile.topArtists.map((a) => a.name)).not.toContain("Probeband Ost");
  884 | 		await page.goto("/profil");
  885 | 		await page.getByRole("radio", { name: "Alles" }).check();
  886 | 		await expect(page.locator(".profile__source")).toContainText(
  887 | 			"8 importierte Wiedergaben sind ausgeschlossen",
  888 | 		);
  889 | 
  890 | 		// Another tab changes it meanwhile: this one's older state is refused, not taken over.
  891 | 		await page.goto("/auswahl");
  892 | 		await page.getByLabel("Gruppieren").selectOption("artist");
```