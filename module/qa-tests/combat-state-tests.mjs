export async function runCombatStateTests({ test, assert, createActor }) {
  await test("combat state defaults and spending/reset helpers work", async () => {
    const actor = await createActor();
    assert(actor.system.combatState.actionAvailable === true, "Action should default available");
    assert(actor.system.combatState.reactionAvailable === true, "Reaction should default available");
    assert(actor.system.combatState.phaseCounter === 0, "Phase counter should default 0");
    assert(actor.system.combatState.phasesSinceRecovery === 0, "Recovery counter should default 0");
    assert(await game.dbzf.combatState.spendAction(actor) === true, "spendAction failed");
    assert(actor.system.combatState.actionAvailable === false, "Action not spent");
    assert(await game.dbzf.combatState.spendAction(actor, { warn: false }) === false, "spendAction should fail when unavailable");
    assert(await game.dbzf.combatState.spendReaction(actor) === true, "spendReaction failed");
    assert(actor.system.combatState.reactionAvailable === false, "Reaction not spent");
    assert(await game.dbzf.combatState.spendReaction(actor, { warn: false }) === false, "spendReaction should fail when unavailable");
    await game.dbzf.combatState.resetPhase(actor);
    assert(actor.system.combatState.actionAvailable === true, "Reset did not restore action");
    assert(actor.system.combatState.reactionAvailable === true, "Reset did not restore reaction");
    await game.dbzf.combatState.advancePhase(actor);
    assert(actor.system.combatState.phaseCounter === 1, "Advance did not increment phase");
    assert(actor.system.combatState.phasesSinceRecovery === 1, "Advance did not increment recovery counter");
  });

  await test("boost activation spends resources and expires by phase", async () => {
    const actor = await createActor();
    const [boost] = await actor.createEmbeddedDocuments("Item", [{
      name: "QA Timed Boost",
      type: "boost",
      system: {
        activationCost: "reaction",
        durationPhases: 2,
        showChatOnActivation: false,
        effects: [{ enabled: true, label: "Physical", target: "characteristics.physical.effective", mode: "add", value: 5 }]
      }
    }]);
    await game.dbzf.boosts.activateBoost(actor, boost);
    assert(actor.system.combatState.reactionAvailable === false, "Boost did not spend reaction");
    assert(actor.items.get(boost.id).system.active === true, "Boost did not activate");
    assert(actor.items.get(boost.id).system.remainingPhases === 2, "Boost duration was not set");
    actor.prepareData();
    assert(actor.system.characteristics.physical.effective === 15, "Active boost effect did not apply");
    await game.dbzf.combatState.advancePhase(actor);
    assert(actor.items.get(boost.id).system.remainingPhases === 1, "Boost did not decrement on phase advance");
    await game.dbzf.combatState.advancePhase(actor);
    assert(actor.items.get(boost.id).system.active === false, "Boost did not expire");
  });

  await test("boost activation spends its resolved Ki cost (and aborts if short)", async () => {
    const actor = await createActor("QA Boost Ki Cost");
    await actor.update({ "system.resources.battlePower.value": 1000, "system.resources.ki.value": 100 });
    // BP effective 1000 => 10% + 50 resolves to 150.
    const [boost] = await actor.createEmbeddedDocuments("Item", [{
      name: "QA Costly Boost", type: "boost",
      system: { activationCost: "none", cost: "10% + 50", showChatOnActivation: false }
    }]);
    assert(boost.system.costResolved === 150, "Boost cost should resolve to 150", { actual: boost.system.costResolved });

    // Only 100 charged Ki -> activation must fail and spend nothing.
    const failed = await game.dbzf.boosts.activateBoost(actor, boost);
    assert(failed === null, "Boost should not activate without enough Ki");
    assert(actor.items.get(boost.id).system.active === false, "Boost should stay inactive when Ki is short");
    assert(actor.system.resources.ki.value === 100, "Failed boost activation must not spend Ki", { actual: actor.system.resources.ki.value });

    // Top up and activate -> Ki is deducted.
    await actor.update({ "system.resources.ki.value": 300 });
    await game.dbzf.boosts.activateBoost(actor, actor.items.get(boost.id));
    assert(actor.items.get(boost.id).system.active === true, "Boost should activate with enough Ki");
    assert(actor.system.resources.ki.value === 150, "Boost activation should spend resolved Ki cost (300 - 150)", { actual: actor.system.resources.ki.value });
  });

  await test("indefinite boosts stay active until manually deactivated", async () => {
    const actor = await createActor();
    const [boost] = await actor.createEmbeddedDocuments("Item", [{
      name: "QA Indefinite Boost",
      type: "boost",
      system: {
        activationCost: "none",
        durationPhases: 0,
        showChatOnActivation: false
      }
    }]);
    await game.dbzf.boosts.activateBoost(actor, boost);
    await game.dbzf.combatState.advancePhase(actor);
    await game.dbzf.combatState.advancePhase(actor);
    assert(actor.items.get(boost.id).system.active === true, "Indefinite boost should not expire from phase advancement");
    await game.dbzf.boosts.deactivateBoost(actor, actor.items.get(boost.id));
    assert(actor.items.get(boost.id).system.active === false, "Indefinite boost did not manually deactivate");
  });

  await test("conditions register as Foundry status effects and sync both ways", async () => {
    const ids = (CONFIG.statusEffects ?? []).map(effect => effect.id);
    for (const id of ["dbzfBurn", "dbzfSlow", "dbzfImmobilized", "dbzfSealed"]) {
      assert(ids.includes(id), `CONFIG.statusEffects is missing ${id}`, { actual: ids.join(",") });
    }
    const actor = await createActor("DBZF QA Status");
    await actor.update({ "system.combatState.activeConditions": [] });

    // system condition -> token status
    await game.dbzf.statusEffects.addCondition(actor, { key: "sealed", sourceName: "QA", rating: 2, saveSkill: "mind", saveDC: 20 });
    await new Promise(resolve => setTimeout(resolve, 600));
    let statuses = actor.effects.filter(e => e.statuses?.size).flatMap(e => Array.from(e.statuses));
    assert(statuses.includes("dbzfSealed"), "Sealed condition did not create a token status", { actual: statuses.join(",") });

    // token status -> system condition, with no duplicate effects
    await actor.toggleStatusEffect("dbzfImmobilized", { active: true });
    await new Promise(resolve => setTimeout(resolve, 900));
    statuses = actor.effects.filter(e => e.statuses?.size).flatMap(e => Array.from(e.statuses));
    assert(statuses.length === new Set(statuses).size, "Status sync duplicated effects", { actual: statuses.join(",") });
    const keys = actor.system.combatState.activeConditions.map(c => c.key);
    assert(keys.includes("immobilized"), "Token HUD toggle did not add the system condition", { actual: keys.join(",") });
  });

  await test("Team Attack assists contribute dice and qualities, not just an attack bonus", async () => {
    const fighter = await createActor("DBZF QA Assisted");
    await fighter.update({
      "system.resources.ki.value": 300, "system.resources.ki.charged": 300,
      "system.skills.fighting.rank": 20,
      "system.combatState.pending.teamAttack": [
        { assister: "Ally", label: "Fighting", bonus: 12, techniqueName: "Combo", bonusDice: 7, qualities: "Deadly 2" }
      ]
    });
    const stored = fighter.system.combatState.pending.teamAttack[0];
    assert(stored.bonusDice === 7, "bonusDice must survive the schema", { actual: stored.bonusDice });
    assert(stored.qualities === "Deadly 2", "qualities must survive the schema", { actual: stored.qualities });

    const baseDice = game.dbzf.rollAttack ? null : null;
    await game.dbzf.rollAttack(fighter, "fighting", { attackName: "QA Assisted", consumeAction: false });
    const attack = game.messages.contents.at(-1).getFlag("dbz-fuzion-calibrated", "attack");
    assert(attack.qualityRatings.deadly === 2, "Contributed qualities must reach qualityRatings",
      { actual: attack.qualityRatings.deadly });
    assert((fighter.system.combatState.pending.teamAttack ?? []).length === 0, "Assist should be consumed");
  });

  await test("core status effects survive and the tracker's Defeated button marks linked and unlinked tokens", async () => {
    const ids = CONFIG.statusEffects.map(effect => effect.id);
    for (const id of ["dead", "unconscious", "prone", "stun"]) assert(ids.includes(id), `Core status ${id} is missing`);
    assert(ids.length === new Set(ids).size, "Status ids must be unique", { actual: ids.join(",") });
    await withScene(async scene => {
      const actor = await createActor("DBZF QA Defeated");
      const base = (await actor.getTokenDocument({ x: 0, y: 0 })).toObject();
      const tokens = await scene.createEmbeddedDocuments("Token", [{ ...base, actorLink: true }, { ...base, actorLink: false }]);
      const combat = await Combat.create({ scene: scene.id });
      try {
        await combat.createEmbeddedDocuments("Combatant", tokens.map(token => ({ tokenId: token.id, sceneId: scene.id, actorId: actor.id })));
        for (const combatant of combat.combatants) {
          await ui.combat._onToggleDefeatedStatus(combatant);
          assert(combatant.isDefeated && combatant.actor.statuses.has("dead"), "Defeated was not marked on the token");
          await ui.combat._onToggleDefeatedStatus(combatant);
          assert(!combatant.isDefeated && !combatant.actor.statuses.has("dead"), "Defeated was not cleared from the token");
        }
      } finally {
        await combat.delete();
      }
    });
  });

  await test("two unlinked tokens of one actor both get their condition icon", async () => {
    await withScene(async scene => {
      const actor = await createActor("DBZF QA Twins");
      const base = { ...(await actor.getTokenDocument({ x: 0, y: 0 })).toObject(), actorLink: false };
      const tokens = await scene.createEmbeddedDocuments("Token", [base, base]);
      await Promise.all(tokens.map(token => game.dbzf.statusEffects.addCondition(token.actor, { key: "burn", rating: 1, value: 1, remainingTicks: 2 })));
      await new Promise(resolve => setTimeout(resolve, 900));
      for (const token of tokens) assert(token.actor.statuses.has("dbzfBurn"), "A Burning token is missing its icon");
    });
  });

  await test("linking a placed token links the prototype, and unlinking it does not", async () => {
    await withScene(async scene => {
      const actor = await createActor("DBZF QA Link");
      await actor.update({ "prototypeToken.actorLink": false });
      const [token] = await scene.createEmbeddedDocuments("Token", [(await actor.getTokenDocument({ x: 0, y: 0 })).toObject()]);
      assert(token.actorLink === false, "Fixture token should start unlinked");
      await token.update({ actorLink: true });
      await new Promise(resolve => setTimeout(resolve, 400));
      assert(actor.prototypeToken.actorLink === true, "Prototype did not follow the linked token");
      assert((await actor.getTokenDocument({ x: 0, y: 0 })).actorLink === true, "The next dragged token should be linked");
      await token.update({ actorLink: false });
      await new Promise(resolve => setTimeout(resolve, 400));
      assert(actor.prototypeToken.actorLink === true, "Unlinking one token must not unlink the prototype");
    });
  });

  await test("Dodge gives +50% Evasion for the Phase only", async () => {
    const actor = await createActor("DBZF QA Dodge");
    await actor.update({ "system.skills.evasion.rank": 21, "system.characteristics.combat.base": 10 });
    assert(actor.system.skills.evasion.total === 31, "Baseline Evasion wrong", { actual: actor.system.skills.evasion.total });
    for (const end of ["advancePhase", "resetPhase", "restartPhases"]) {
      await game.dbzf.combatState.setPending(actor, "dodge", true);
      assert(actor.system.skills.evasion.total === 47, "Dodge should raise 31 to 47", { actual: actor.system.skills.evasion.total });
      actor.prepareData();
      assert(actor.system.skills.evasion.total === 47, "Dodge must not stack when data is prepared again", { actual: actor.system.skills.evasion.total });
      await game.dbzf.combatState[end](actor);
      assert(actor.system.skills.evasion.total === 31, `${end} should end Dodge`, { actual: actor.system.skills.evasion.total });
    }
  });

  await test("Dodge does not compound with Slip Free, and Break Free boosts one Body check", async () => {
    const actor = await createActor("DBZF QA Escape");
    await actor.update({ "system.skills.evasion.rank": 30, "system.skills.body.rank": 10, "system.combatState.pending.dodge": true });
    await game.dbzf.reactions.rollSlipFree(actor, { dc: 10, mode: "reaction" });
    assert(game.messages.contents.at(-1).rolls[0].formula.replace(/\s/g, "") === "3d6+50", "Slip Free should be 40 x 1.25",
      { actual: game.messages.contents.at(-1).rolls[0].formula });
    await game.dbzf.combatState.setPending(actor, "breakFree", true);
    const boosted = await game.dbzf.rollSkill(actor, "body");
    assert(boosted.formula.replace(/\s/g, "") === "3d6+30", "Break Free should make Body 20 roll as 30", { actual: boosted.formula });
    const normal = await game.dbzf.rollSkill(actor, "body");
    assert(normal.formula.replace(/\s/g, "") === "3d6+20", "Break Free should be spent after one check", { actual: normal.formula });
  });

  await test("Team Attack contributes damage dice without a technique", async () => {
    const helper = await createActor("DBZF QA Helper");
    await helper.update({ "system.skills.fighting.rank": 40 });
    const fighter = await createActor("DBZF QA Fighter");
    await withScene(async scene => {
      const [token] = await scene.createEmbeddedDocuments("Token", [(await fighter.getTokenDocument({ x: 0, y: 0 })).toObject()]);
      const targets = game.user.targets;
      Object.defineProperty(game.user, "targets", { value: new Set([{ actor: token.actor, _drawTargetArrows() {} }]), configurable: true, writable: true });
      try {
        await helper.sheet.render({ force: true });
        helper.sheet.element.querySelector('[data-action="team-attack"]').click();
        for (let i = 0; i < 40 && !document.querySelector(".dbzf-team-attack"); i++) await new Promise(resolve => setTimeout(resolve, 50));
        document.querySelector(".dbzf-team-attack").closest("dialog, .application").querySelector('[data-action="yes"]').click();
        for (let i = 0; i < 40 && !fighter.system.combatState.pending.teamAttack.length; i++) await new Promise(resolve => setTimeout(resolve, 50));
      } finally {
        game.user.targets = targets;
        await helper.sheet.close();
      }
      const [assist] = fighter.system.combatState.pending.teamAttack;
      assert(assist?.bonus === 5 && assist?.bonusDice === 5, "10% of Fighting 50 and of 50d6 should both be 5", { actual: assist });
      const attack = await game.dbzf.rollAttack(fighter, "fighting", { consumeAction: false });
      assert(attack.damage.count === 15, "Fighter should roll 10 + 5 damage dice", { actual: attack.damage.count });
    });
  });

  await test("A helper's Super, Full Power or True boosts only their share unless the fighter uses one", async () => {
    // Skill total 100 and a helper worth +20 attack / +7 dice, so every share is easy to read.
    const roll = async (own, shared) => {
      const fighter = await createActor("DBZF QA Team Special");
      await fighter.update({
        "system.characteristics.combat.base": 10, "system.skills.fighting.rank": 90,
        "system.combatState.pending.teamAttack": [{ assister: "Ally", label: "Power", bonus: 20, bonusDice: 7, qualities: shared }]
      });
      const plain = fighter.system.characteristics.physical.effective + 90;
      const result = await game.dbzf.rollAttack(fighter, "fighting", { consumeAction: false, qualities: own });
      const attack = game.messages.contents.at(-1).getFlag("dbz-fuzion-calibrated", "attack");
      return { extra: result.damage.count - plain - 7, ratings: attack.qualityRatings };
    };
    const helperOnly = await roll("", "Deadly 1; True 1");
    assert(helperOnly.extra === 20, "Helper's True should add 100% of the +20 share only", { actual: helperOnly.extra });
    assert(helperOnly.ratings.true === 0 && helperOnly.ratings.deadly === 1, "The fighter keeps Deadly but not True", { actual: helperOnly.ratings });
    const fighterOnly = await roll("Full Power", "");
    assert(fighterOnly.extra === 60, "Fighter's Full Power should cover 100 and the +20 share", { actual: fighterOnly.extra });
    const same = await roll("Full Power", "Full Power 1");
    assert(same.extra === 60, "The same modifier must not count twice on the share", { actual: same.extra });
    const mixed = await roll("Super", "True 1");
    assert(mixed.extra === 50, "Super on both (25 + 5) plus the helper's True on their share (20)", { actual: mixed.extra });
  });

  await test("Restart Phases clears unused Team Attack and All Out bonuses", async () => {
    const actor = await createActor("DBZF QA Restart Pending");
    await actor.update({ "system.combatState.pending.allOut": true, "system.combatState.pending.teamAttack": [{ assister: "Ally", bonus: 5 }] });
    await game.dbzf.combatState.restartPhases(actor);
    const pending = actor.system.combatState.pending;
    assert(!pending.allOut && !pending.teamAttack.length, "Leftover bonuses must not reach the next fight", { actual: pending });
  });

  await test("Activating a boost from its own sheet pays its cost and starts its duration", async () => {
    const actor = await createActor("DBZF QA Boost Sheet");
    await actor.update({ "system.resources.battlePower.value": 1000, "system.resources.ki.value": 500 });
    const [boost] = await actor.createEmbeddedDocuments("Item", [{ name: "QA Sheet Boost", type: "boost", system: { activationCost: "action", cost: "100", durationPhases: 2 } }]);
    await boost.sheet.render({ force: true });
    try {
      const box = boost.sheet.element.querySelector('[name="system.active"]');
      box.checked = true;
      box.dispatchEvent(new Event("change", { bubbles: true }));
      for (let i = 0; i < 40 && !boost.system.active; i++) await new Promise(resolve => setTimeout(resolve, 50));
      assert(boost.system.active && boost.system.remainingPhases === 2, "Duration should start", { actual: boost.system.remainingPhases });
      assert(actor.system.resources.ki.value === 400 && !actor.system.combatState.actionAvailable, "Ki and Action should be spent");
    } finally {
      await boost.sheet.close();
    }
  });
}

// A throwaway inactive scene, removed again however the test ends.
async function withScene(callback) {
  const scene = await Scene.create({ name: "DBZF QA Scene" });
  try {
    await callback(scene);
  } finally {
    await scene.delete();
  }
}
