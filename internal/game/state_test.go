package game

import (
	"fmt"
	"reflect"
	"testing"
	"time"
)

type gamePaused struct {
	Reason         string   `json:"reason"`
	HostMissing    bool     `json:"hostMissing"`
	MissingPlayers []string `json:"missingPlayers"`
}

type gameEnd struct {
	Reason  string   `json:"reason"`
	Results []result `json:"results"`
}

func TestGameLifecycle(t *testing.T) {
	r := newRoom(t, nil)
	ctrl := newControl(t, r)
	alice := newPlayer(t, r, "alice")

	send(r, alice, "buzz", nil)
	expectError(t, alice, "wrong-state")
	send(r, ctrl, "start-game", nil)
	expectError(t, ctrl, "not-ready")
	send(r, ctrl, "start-game", "force")
	expectError(t, ctrl, "bad-data")
	send(r, alice, "ready", map[string]bool{"ready": true})
	expectState(t, ctrl, stateReady)
	send(r, ctrl, "start-game", nil)
	expectError(t, ctrl, "no-pack")
	send(r, ctrl, "configure", obj{"pack": "basic"})
	expect(t, ctrl, "configured", nil)
	send(r, ctrl, "start-game", nil)
	expectError(t, ctrl, "no-host")

	host := join(r, RoleHost, nil)
	expect(t, host, "welcome", nil)
	send(r, ctrl, "score-adjust", map[string]any{"name": "alice", "delta": 10})
	send(r, ctrl, "start-game", nil)
	expect(t, ctrl, "game-start", nil)
	send(r, alice, "join-team", map[string]string{"team": "late"})
	expectError(t, alice, "wrong-state")

	var paused gamePaused
	send(r, ctrl, "pause", nil)
	expect(t, ctrl, "game-paused", &paused)
	if paused.Reason != "control" {
		t.Fatalf("pause reason = %q, want control", paused.Reason)
	}
	send(r, alice, "buzz", nil)
	expectError(t, alice, "wrong-state")
	send(r, ctrl, "resume", nil)
	expect(t, ctrl, "game-resumed", nil)

	send(r, ctrl, "end-game", nil)
	var end gameEnd
	expect(t, ctrl, "game-end", &end)
	if end.Reason != "ended" || !reflect.DeepEqual(end.Results, []result{{Name: "alice"}}) {
		t.Fatalf("game-end = %+v, want ended with alice reset to 0", end)
	}
	var lobby lobbyUpdate
	expect(t, ctrl, "lobby-update", &lobby)
	if lobby.State != stateLobby || lobby.Players[0].Ready {
		t.Fatalf("lobby = %+v, want back to lobby with alice not ready", lobby)
	}

	send(r, alice, "ready", map[string]bool{"ready": true})
	expectState(t, ctrl, stateReady)
	send(r, ctrl, "start-game", nil)
	expect(t, ctrl, "game-start", nil)
	send(r, ctrl, "abort", nil)
	expect(t, ctrl, "game-end", &end)
	if end.Reason != "aborted" {
		t.Fatalf("reason = %q, want aborted", end.Reason)
	}
	expectState(t, ctrl, stateLobby)
}

func TestTechnicalPauseHost(t *testing.T) {
	r := newRoom(t, nil)
	alice := newPlayer(t, r, "alice")
	ctrl, host := startGame(t, r, alice)

	var paused gamePaused
	r.Disconnect(host.Client)
	expect(t, ctrl, "game-paused", &paused)
	if !reflect.DeepEqual(paused, gamePaused{"technical", true, []string{}}) {
		t.Fatalf("paused = %+v, want technical with host missing", paused)
	}
	send(r, ctrl, "resume", nil)
	expect(t, ctrl, "game-paused", &paused)
	if !paused.HostMissing {
		t.Fatal("resume without host must stay in technical pause")
	}
	host = join(r, RoleHost, nil)
	expect(t, ctrl, "game-resumed", nil)

	// A host lost during a control pause turns the resume into a technical pause.
	send(r, ctrl, "pause", nil)
	expect(t, ctrl, "game-paused", nil)
	r.Disconnect(host.Client)
	settle(t, r, ctrl)
	send(r, ctrl, "resume", nil)
	expect(t, ctrl, "game-paused", &paused)
	if paused.Reason != "technical" || !paused.HostMissing {
		t.Fatalf("paused = %+v, want technical with host missing", paused)
	}
}

func TestTechnicalPausePlayer(t *testing.T) {
	r := newRoom(t, nil)
	alice := newPlayer(t, r, "alice")
	bob := join(r, RolePlayer, nil)
	var w struct {
		Token string `json:"token"`
	}
	expect(t, bob, "welcome", &w)
	send(r, bob, "identify", map[string]string{"name": "bob"})
	expect(t, bob, "lobby-update", nil)
	ctrl, _ := startGameWith(t, r, obj{"pack": "basic", "pauseOnLeave": true}, alice, bob)

	var paused gamePaused
	r.Disconnect(alice.Client)
	expect(t, ctrl, "game-paused", &paused)
	if !reflect.DeepEqual(paused.MissingPlayers, []string{"alice"}) || paused.HostMissing {
		t.Fatalf("paused = %+v, want alice missing", paused)
	}
	// Any connection change during the pause refreshes the missing list.
	newControl(t, r)
	expect(t, ctrl, "game-paused", nil)

	// Kicking the missing player resumes the game.
	send(r, ctrl, "kick", map[string]string{"name": "alice"})
	expect(t, ctrl, "kicked", nil)
	expect(t, ctrl, "game-resumed", nil)

	// Resuming without kick tolerates bob until he comes back.
	r.Disconnect(bob.Client)
	expect(t, ctrl, "game-paused", nil)
	send(r, ctrl, "resume", nil)
	expect(t, ctrl, "game-resumed", nil)

	bob = join(r, RolePlayer, map[string]string{"token": w.Token})
	expect(t, bob, "welcome", nil)
	r.Disconnect(bob.Client)
	expect(t, ctrl, "game-paused", &paused)
	if !reflect.DeepEqual(paused.MissingPlayers, []string{"bob"}) {
		t.Fatalf("paused = %+v, want bob missing again after reconnecting", paused)
	}
}

// A player away less than the grace does not pause the game; longer, it does. The TV pauses at once.
func TestGrace(t *testing.T) {
	r := newRoom(t, nil)
	r.grace = 150 * time.Millisecond
	alice, token := newPlayerWithToken(t, r, "alice")
	bob := newPlayer(t, r, "bob")
	ctrl, _ := startGameWith(t, r, obj{"pack": "basic", "pauseOnLeave": true}, alice, bob)

	// A phone locking for a moment: back before the grace, nothing happens.
	r.Disconnect(alice.Client)
	expectNo(t, r, ctrl, "game-paused")
	alice = join(r, RolePlayer, map[string]string{"token": token})
	expect(t, alice, "welcome", nil)
	time.Sleep(200 * time.Millisecond)
	expectNo(t, r, ctrl, "game-paused")

	// Away for good: the game pauses once the grace is over.
	r.Disconnect(bob.Client)
	expectNo(t, r, ctrl, "game-paused")
	var paused gamePaused
	expect(t, ctrl, "game-paused", &paused)
	if fmt.Sprint(paused.MissingPlayers) != "[bob]" {
		t.Fatalf("paused = %+v, want bob missing", paused)
	}
}

// By default the game goes on without a player who leaves; they rejoin later. The TV leaving still pauses.
func TestPlayerLeavingDoesNotPauseByDefault(t *testing.T) {
	r := newRoom(t, nil)
	alice := newPlayer(t, r, "alice")
	bob := newPlayer(t, r, "bob")
	ctrl, host := startGame(t, r, alice, bob)
	r.Disconnect(bob.Client)
	// Control is told all the same, to show who is away.
	var l struct {
		Players []struct {
			Name      string
			Connected bool
		}
	}
	expect(t, ctrl, "lobby-update", &l)
	if l.Players[1].Name != "bob" || l.Players[1].Connected {
		t.Fatalf("lobby-update = %+v, want bob disconnected", l)
	}
	expectNo(t, r, ctrl, "game-paused")
	r.Disconnect(host.Client)
	var paused gamePaused
	expect(t, ctrl, "game-paused", &paused)
	if len(paused.MissingPlayers) != 0 {
		t.Fatalf("paused = %+v, want only the TV missing", paused)
	}
}

func TestForcedStart(t *testing.T) {
	r := newRoom(t, nil)
	ctrl := newControl(t, r)
	newPlayer(t, r, "alice")
	send(r, ctrl, "configure", obj{"pack": "basic"})
	expect(t, ctrl, "configured", nil)
	host := join(r, RoleHost, nil)
	expect(t, host, "welcome", nil)
	// Alice never said she was ready: the gamemaster starts anyway.
	send(r, ctrl, "start-game", obj{"force": true})
	expect(t, ctrl, "game-start", nil)
}
