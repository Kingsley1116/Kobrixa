import { gunzipSync } from "node:zlib";
import { writeSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { Namespace, parseHead, storedRecoverySchema } from "../namespace.js";
import { createHash, randomUUID } from "node:crypto";
import { createNodePersistenceFs, type PersistenceFaultPoint } from "../filesystem.js";
import { AtomicStore } from "../atomic-store.js";
import type { PublicationTicket, StoredRecovery } from "../engine-port.js";

export const owner = {
  sourceKey: "builtin:kobrixa.lab",
  pluginId: "kobrixa.lab",
  generation: 1,
  hostEpoch: "00000000-0000-4000-8000-000000000001",
  processEpoch: "00000000-0000-4000-8000-000000000002",
};
export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export async function openProfile(
  root: string,
  hostEpoch = owner.hostEpoch,
  fault?: (p: PersistenceFaultPoint, edge: "before" | "after") => Promise<void>,
) {
  const clock = { now: 0 };
  const fs = await createNodePersistenceFs(
    root,
    { hostEpoch, assertHeld() {} },
    { now: () => clock.now, ...(fault ? { fault } : {}) },
  );
  const store = new AtomicStore(fs);
  await store.initialize();
  return { store, clock, fs };
}
export async function retained(store: AtomicStore, id: string = randomUUID()) {
  const bytes = Buffer.from([1]),
    recordId = randomUUID();
  const ticket: PublicationTicket = {
    id: randomUUID(),
    owner,
    deadlineMonotonicMs: 120000.125,
    target: { kind: "record", id: recordId, expectedRevision: null },
    metadata: {
      kind: "record",
      deleted: false,
      record: {
        id: recordId,
        revision: "r_" + randomUUID().replaceAll("-", ""),
        kind: "lab.samples",
        schemaVersion: 1,
        label: "Lab",
        mediaType: "application/octet-stream",
        byteLength: 1,
        sha256: digest(bytes),
        createdAt: 1,
        updatedAt: 1,
        checkpoint: "none",
        interrupted: false,
      },
    },
  };
  await store.reserve(ticket, 1);
  await store.append(ticket, 0, bytes);
  await store.seal(ticket, 1, digest(bytes));
  const pin = await store.retainSealed(ticket);
  const row: StoredRecovery = {
    id,
    owner,
    report: {
      state: "retryable",
      blocker: true,
      recovery: id,
      retryAction: randomUUID(),
      pendingSettings: false,
      records: [
        {
          id: recordId,
          committedRevision: null,
          final: false,
          payload: "complete-staging",
          expiresAt: 130000,
        },
      ],
      errors: [],
    },
    ticket,
    sealedPin: pin.pin,
    expiresAt: 130000,
  };
  return { row, pin, ticket };
}

// Exact object and head pairs emitted by the 7228dde writer.
export const frozen = {
  registeredAfter: {
    object:
      "H4sIAAAAAAACE9VUTW/cIBD9L5xDamMwsLcceqjaSFVb9VJV1QDDBsVrLMymWUX57x12kzSKVCk5lgMS4/l6M+/5jsVcdlC/Y1lTntmmP2M3MO2Rbe5YCmzDQh9hFE7xYew0l9ELbmIcuZQ6DqofjPEDO2P594ylBa15Xzx+xAPFun2aapo3Fdd6fpXXSo7LtN+m+UNL/dy8RYqH+thDs75fsr8it+7h8OMl22Uenw+nb4lL9riub4gS7P6MFVxyqcfOK1TCTZZaDuAmpKRuyv66Aatlj1QD55Dm7VesBGu7sk2EacWWxOcS6P3jcWrRO4Ou5+hU5HIYFQctPFdKQASD0Y9A6X3e7VKtGL7gTTotgJVfSto+dqaX1kjZgbJOe2299Z3XwzBGCoxphump/AKHKUOrSwmXCStyAkNj3pIr3i6p4HpBGHth6Zyr+59kLiWX1vHPU/s3WA6vX/dxRhf+tC9GoMQgreYdBs9l8Ja7wTseVNAYrAGhdZt1TTTM+kStIVgvrDC865FWZJThYIzgA4xj1Moqg/3/TK2AEKY042Wec81z8pdr20H7fsZ2WCFAhQbsOs3hSLzGIvZIp78SfB2ZynMOjR5BWzU4bTsJaB3IaGgXFGM1hIbqoepxVE+lV3+FO3j+O5jA4dS6aM22vkOCb4cFj6G39d0yQZqbVA4VP+G8rTQiwrdegVAjOeHgOi+lsCb63hOpIboovbF2jM4KKTSg7FGO0jo7SA/SKmt7p40SzijVZFKQpBmOFO5O49sv4aWJOvfXS04z2dic56ZfehDR9wu5PqjluJcmkWeGCmV74uXLTbxl/iQ09G/W8j3VXxEmDJ9TC7EAjjwGbkIvOKkOuQ1R8IBCj4DCDKL/h6rv/wBQ1LX8zgUAAA==",
    objectHash: "009aba6a52ad35115b0f5a6506224a5db0c96fd91b6030b617cf3aa967ea068a",
    head: "H4sIAAAAAAACE62QS27DMAxE76K1VVA/Ws4NCnTdbUFJVKIktgtZDWAEuXuV9gJddEuAb+bNXeS1ztTeuW5lXcRBDWLmRokaicNdXMqSxEFUjuuN6y4GceG9H5LKhDo4aRBGaXPU0ueM0toxG6eM99GIxyAa1SO3/yCt4cyxPQkfPHJ2yYKPE1gzoYfk7eS8SynrKaaX89ZVBhH2xm+8HNupe1mPg9hOpB12CMBEgZCcptRTlAuQHaED1NqSSwHihDlNKiAYCKjGmA3RhCMToKdO7yZcPn/cKt/K73x/aNdf4zrPpb0+9wBtxh6eJBgTpGUbZNDaSE2YFAKD0qZ/pK9KoVxLe06Wy5UlLUmm0ku0te5y25coHo9vUdFTCc8BAAA=",
    headHash: "ceea404453a713a35bd231a271c6679db782afdf1cb17a7165eae193f6203cd8",
  },
  equal: {
    object:
      "H4sIAAAAAAAAE+VUy44kJxD8lzzDuKCgqqjbHnywvCtZtuWLtbISyOpGTUMJ6PG0Vv3vFj0Pr1/S7tkckFBCZGRGJJ9gy+WM7RcqNeQEq2DwiPFCsH6C4GGFYaF5JGe4MlZyNaLkCwnPx2320yYMShqBQf49UemPar4UR9/TFVawlxBbSOsp2xKe8CGiBQZ7vBxC+q6D/zVwoEQF2yuPY67t2z27Y2fxsvh9U31bXo8vS3Tokh3V+hWvJNwYFNpzaXf2DRvBCoVauaKNBAxszO7Ui2vlQv2yy49Url/emzvYO/dcGBi7uW0RihsnFVeDldy6eeTK47zMWmtPspdCyYd0+IlaC+lQYd0w1pf0xVdYf30RyC9KWClmPkhruPJu4+iE5iTHxRict2XQwMDl8zm0Rv5HegzPWqdLjAy2kDC+we94jRk7rsvnPVIjXhseQjoAA3raQ6H6rsEqpDHGPOjbRwZUSi6d0ccbgxbcidr/yj6e0MeQ6ENOueUU3IfaG9TjD0JqBg3L4bknp5D83V5dRGBfpSA97eT+IeCNwZkaemz4bwk8dQ393+zzJs8Xpi5vKaH8tox+EmrwwyxmpcdpmYx2mtQ2TtMwOAXslUVE+1Cx26gCg+qOdMbPf5qIliKs8P6u35l8wJ+ve58/3PcY3F3Mb7Jr1HhthfDcx/Ha6D2lQzveMeoRpZ5gBWU3LaTcRqW0Vk6P1pMkaxfnpZ1p9GIaBvTTKNy4aNR+do7k6OZ50Uob7DNSCBv5u78ZXHb/2ckdyZ32HFKDFVJO/WcIqVEpl/3PBt9uNwaVMJL/IfR2ObfNo/GCW2U2rtS2cKPkwLfZD0IuC4lB/cdk3f4Ane0JU50FAAA=",
    objectHash: "b5fade77f90e37adcd3675d55589280ebd405a552444d4f3f1dfea4690759cae",
    head: "H4sIAAAAAAAAE62QS07DMBQA7/LWNnL8jXMDJNZs0bPfc+u2SZBjKkVV744CF2DBBUYz84Cythn7O7etrgtMg4CZOxJ2hOkB17oQTNA4r3duOwi48g4TqJGD4RyljUlLa1DLkQeSpgTyZYio2cBTQMd24v4fpDVdOPeD8EFDScqM3quClhKPMUY0yWTrjFfoXi7buoCAtHd+4+XUzzAN1gQB2xm18zBBcgWJQyhRsQlImYwPjpxzY9Sj4kRWOXROW2vJFlMGKozWRxVczMggjhKunz9tje/1d98f7EBAXue59tfjRyHMHHyRWfkk7RC1RD0a6bxW1qexYBlAAH01TPVW+7Gs1BtLXEhSbZz72na57UuG5/MbJCFcJ88BAAA=",
    headHash: "8c360bd8937813e29c68d2a589e16c89146546e6e9dbefbe023f02493f98976f",
  },
  uncertain: {
    object:
      "H4sIAAAAAAAAE+WUS2/cIBSF/8td21MbY/zYddFF1USq2qqbKqoucD2DBoMFOM0o8n+vmEzS9LFI1mWBhDDnXM7H9T1MPsyYvlKIxjsY6wJu0a4E4z0YDSOIVkxtz0UpBlIlZ1iVKAUvezWInhqskAsowP9wFPKh6Neg6AOdYAS5GpuMG49eBnOHO4sSCljsujfufRb/fWNPjgKmxzoOPqZ3i1cHGKG6jPI88Tz1j8vLqLN08IpifMUpBlsBgRYf0rn6hIlghNUpCgmNgwKk9eqYL5fCSvlj5W8pnF6ezUJOG7f/TCkZt48wTmjjRSnoCOO3S9a8FU0nJl2inKqSN4JKlEpk5WaY2p4p3UEBys+zSYn0J7o1D9jcam0Bk3Fon+QXPFmPWdd5R7DdFEAh+JANb7YCklFHSv8VaE2orXF07Z1P3hl1HWGsWd7f1awtIGHYP2RyNC4X/sAIilcBoruF1F98tgJmSqgx4b8MNFlKpP94HU94XmgdniwhfJcDw0FVApkaOMdp6OpKNsSYVFxWOrteqrAodxHnxVKEAqI60IzP/wkWJVkY4erMbyZt8MtpyZ2Cy2KNOsN841WiVMYUCOfcOKdEV+T26XDWiAdkrchXkVNbMzY1nLctV20jNTGSsleayY4aXYuqQi2aWjV9i63ulCLWqK7rW94OmFsgECbSb9NZeV30s5U6kDou3rj0+PQLMC5RCOvyK+Bt2wqIhJb0R5PjUo3klehEKQelSs55V/asp7KTlcBB14Ng9QNbEyievdgwDMOu3bafg7rPt0cFAAA=",
    objectHash: "dae1483fa00e171b27bd9a08149c81959242c261fb610f70f860b384b969cf6d",
    head: "H4sIAAAAAAAAE62QS27DIBQA7/LWUAHm6xtU6rrb6gGPhCQ2FaaRrCh3r9xeoIteYDQzDyitLzjeqW+1rTBLBgsNzDgQ5gdc65phhk6p3anvwOBKO8xgjS3Ga8ttoMS1QsExWs19CtbThAK1hSeDgf1E4z9ILV4ojYPwIWRyjmJWShk9hRxVxKC9iFlFryi/XLa2AoO4D3qj9TTOMMvJSAbbGZWxMENGktpPBYUg6WRULuaAwksdkpfBBKVVUlaWaKUoThRvRZy8jsGGVGwGdpRQ/fxp63Svv/v+YAcMUluWOl6PH6kIh6IY7oq2XIdUOErKvLiYDWVN6C0wyF8dY73VcSwr9UYc18xz7ZRG6zvf9jXB8/kNVCHhos8BAAA=",
    headHash: "6a394f4f653f15c26f8f9a5235b151c893b2e73afd644985e005eee4f0456673",
  },
  smaller: {
    object:
      "H4sIAAAAAAAAE+VUy67kJhD9l1qbG4PBNt7NIosoM1KURNlEo6iAcjdqGiygb25r5H+P8H1kksxiZh0WSAhzquo8/AnWlK9Yf6NcfIqw8A4eMdwIlk/gHSyw2n4d1TAxToNmclaKaccVm4QkYxAHPUroIP0ZKbdHJd2ypR/pDguYmw/Vx+WSTPZP+BDQQAdbuJ18/KGB//PiRJEy1tc+zqnU77dkz7BA/7LYscm2za/Hl8UbdE6WSvmGVwL2DjJtKdej+4qVYIFMNd/RBIIOTEj20oar+UbtY5seKd+/npsD7J19HgzkOuGqxMwG0VsmOXdMq35iozajmtSkhDhYouh8PP1Ctfp4KrCsGMpL+ewKLL+/COQMGauEYLKfLJNulGzmQrOVu3HozaS0bFPYdL36Wsn9TI/+Wet4C6GD1UcMb/Ab3kPChmvTdQtUiZWKJx9P0AE9bT5TeVdh4UJrrfePHVDOKbd+Pu4dVG8vVP9X5nGELvhIH1JMNUVvP5RGT7t/4EJ1UDGfnjm5+OgOczUJofsm/ehpI/sf+fYOrlTRYcUvFXDUFHT/Ms+bPF9ZOr+VhPzHuJIiM6MWSLIXvUE+KK17OUwopRqge+0ioHko2ExUoINiz3TFz/8zAQ0FWOD9od+VnMdf71tLH25b8PYQ87tkK1VWaia8tjDeK72neKrnA6OcUaixpcqsiguxDlIqJa0ajCNBxszWCTPR4PjY9+jGgdthVqjcZC2JwU7TrKTS2BKSCSu5w90d3Db32cmeyV625GOFBWKKjRYfK+V82/4meN/3DgphIPeTb3Rph25WqmdcjIpJjYLpmVvG+SiMEHZSev1Srh7Uvv8Fux/i8ZsFAAA=",
    objectHash: "6a66f64b9ea68e47fdd2a36410fd14edf40eb44b2c168c8d8ccf70d053c71a63",
    head: "H4sIAAAAAAAAE62QS27DIBQA7/LWUPF5YPANKnXdbcWDR0JS2xWhkawod6+SXqCLXmA0MzeoW1/SeOd+adsKsxaw8EgljQTzDc5tLTBD57xdue8g4Mw7zFCzqt7ZSWq2UWJwTsainZwMMlFKNnqEu4CR+oHHf5A2OnEeD8JHthMTMWsbPCofyJhKjgm9juSDfjldthUE0D74jdfDOMKs0ToBl2MyzsMMPnlfPVLk5APjVEsxyXrUqhaNXCoqJkQyWfuQQwk510kV5WyedPIWxKOE29ezrfO1/e77gx0IyNuytPH6+FGKYoM6SEPRSFQxSErByoRodDAYoyEQUL57ovbZxnNZ+2SZ1iJL65zH1nd52dcM9/sPZvj0O88BAAA=",
    headHash: "60b56972938c4eebe09719764238e352562c85eb8b01347b812b5811b6acdcdc",
  },
  boundary: {
    object:
      "H4sIAAAAAAAAE+2aSW/cOBBG/0udKY82arvlYATGOJMg2yUIjCJZUhOtJgWS7bgR6L8HbC+TWSLEZ/MdBAiUimTVO37fYbTugOEzOa+tgaFgcIvzkWD4DlrBAJyrThRizPKqKbJaFjLr5VhmXd5LITlykSMwsN8MufiTt0cn6U86wQDiqOegzbC3wuk7vJhRAINlPk7aXMXi/1yYyJDD8HiOnfXhcrFyBwPkD2TnRx0f3ePrA0Us7awk75/xVwkrA0eLdeF8+oCBYICjkeQCagMMxGzlPl4uuCPFj6W9JXf6/d4sZJQ20wcKQZvJwzDi7B8qOeVh+PLQ67bNZSFayqgSTVYL3mTdWLYZH3khVIld1zbAQNrDQYdA6j3d6vuxmeM8Mxi1wfmp/IKn2WKsK+1hmSlQ5gNO2kzAgO4W7ci/CjAUZd/3/QVfvzIg56y7P5G0Knbi3fWn11d/3VzefPj49v2r15c3V2+BwYG8xymu3yVeHrCyJEji1yRBEpskQRKbJEESmyRBEpskQRKbJEESmyRBEpskQRKbJEESmyRBEpskQRKbJEESm7xgQZ51dVi/rgyClnsKLyr+oAjVrA29scYGa7R842MqIK5fFCVnENBN9z3ZaxMPfp9cAPas2ALdLST/k1pY4wwCKgz4fxsoisEF9a/MxNN4fnNr97QluBteVkiyUGUxjnXTq74uuJL52FZVI6uyBPZ4ihnFhceYnfDAwMsdHfDnpMyMgmYY4Po8vwMpjR9PS5QJl2XW8jzMP6wMFDIfHOEhxklOga7JTGF3ruF3WPIGBqjFyIuyHKu65ryWvBKKShKik6oULVWqaPIcVVMVsuo4ctVKSWUl27bjNe+jhdIRBlLnUAeD46J+epM7kvvFahNgAGMNxemZQM4dl78bvK4rA084k3qnY7vKscVi5CoTDR+zustVhpi3Wd5z0bRj0eZV/Ys4yfoDePes/F0kAAA=",
    objectHash: "878cfbd1dbd3d696f63a4805b28399760201b75d68132a11a55cda1947acd798",
    head: "H4sIAAAAAAAAE62QS07DMBQA7/LWNor/dm6AxJoten5+ad02CXJMpajq3VHgAiy4wGhmHjCtbcb+zm2r6wKjEjBzx4IdYXzAtS4FRmhM653bDgKuvMMIzpWYVZ7kYLySlhTJRJOWcUiUyaHLA8JTQMd24v4fpDVfmPpB+MCAWgXtFaVoTaDonTdJG2ddyVzMy2VbFxCQ985vvJz6GcZkhiRgO6N2HkaIIdKUiyq5mOKTn7xBGweXdTQpBT/oQeXgio/KaFQKnaOCKtmAVEKKII4Srp8/bY3v9XffH+xAAK3zXPvr8YMta+vIyByLkdZRkGhClDZ5F8Pkh8wMAspXw1xvtR/LpnpjiUuRpTamvrZdbvtC8Hx+AyCz4LLPAQAA",
    headHash: "a79e58f1166465655d0cc415de4d1fc5651e0393d389a25ae15e043fc6e7cbd2",
  },
} as const;
export function historical(family: keyof typeof frozen) {
  const sample = frozen[family],
    bytes = gunzipSync(Buffer.from(sample.object, "base64")),
    head = gunzipSync(Buffer.from(sample.head, "base64"));
  if (digest(bytes) !== sample.objectHash || digest(head) !== sample.headHash)
    throw Error("fixture hash mismatch");
  return { bytes, head, row: JSON.parse(bytes.toString()).value as StoredRecovery };
}
// Model the RE4R registration window using the captured host serialization order.
export function registeredPublishingCreate() {
  const { row } = historical("registeredAfter");
  const ticket = row.ticket;
  if (ticket?.target.kind !== "record" || ticket.metadata.kind !== "record") throw Error("fixture");
  ticket.target.expectedRevision = null;
  row.report.state = "uncertain";
  delete row.report.retryAction;
  const item = row.report.records[0]!;
  item.committedRevision = ticket.metadata.record.revision;
  item.payload = "checkpoint-only";
  delete item.expiresAt;
  return row;
}
export async function installLegacy(store: AtomicStore, family: keyof typeof frozen) {
  const sample = historical(family),
    ns = await Namespace.open(store.fs, sample.row.owner.sourceKey);
  const parsed = parseHead(sample.head),
    loc = await ns.location(parsed.target, true);
  await writeFile(store.fs.name(ns.object(loc, parsed)), sample.bytes);
  await writeFile(store.fs.name(loc.head), sample.head);
  return {
    ...sample,
    headPath: store.fs.name(loc.head),
    objectPath: store.fs.name(ns.object(loc, parsed)),
  };
}
// The registered revision in the host capture is an empty committed record.
export async function installRegistrationPredecessor(store: AtomicStore) {
  const bytes = gunzipSync(
    Buffer.from(
      "H4sIAAAAAAACE7WSTW/cIBCG/wvnJfUH2OBbj5V6iqJeq2EYsjQYW5itYkX73zvetlFb9dAcyglm5n15mOFFhKXMUD9R2eKSxdSexEwVPFQQ04t4itmLSRTCpXhx+rnhTDziPqAz5FpJTgep+kFLGDuUWncQwFDAAW6qr/G7vSiftbJtaEyrrFGqAW3diKNFiw2OfT8Erv9xa6Wt3r1eveGZZvgVNIGjdFAcsAe3j/Cwr3STPtd3a4KYOeH2Sh8pP9azmBo2OkOnBy6i3jWoVGdNwBYZCIILCo21Q3C2U90IpFpSg7LO9gpBWW1t60ajO2e0ZmssBJX8+8pAzbFO4rL6P0NMjk/rEjPHRF4ysZIPVMpl5VIxBUgbXU/CU6LfAhXKI9W/TeIt/afnlZB971/nkC8psf3ivnDin8Zy5/53L/lpFNfbY9/6YXCZ51g/HC3RfUfBayd95xtuCRoJqnVygFYrhgCtDoW/FHAxxbqzJsREErKXPjJEXcoutz2juF6/AYvaLWQgAwAA",
      "base64",
    ),
  );
  if (digest(bytes) !== "f0348607bfda32ce575cf66b680e6698298fefc3d0ab339a27fa7f2cda7b6a3d")
    throw Error("fixture hash mismatch");
  const head = parseHead(bytes);
  const ns = await Namespace.open(store.fs, historical("registeredAfter").row.owner.sourceKey);
  const loc = await ns.location(head.target, true);
  await writeFile(store.fs.name(ns.object(loc, head)), Buffer.alloc(0));
  await writeFile(store.fs.name(loc.head), bytes);
}
export async function replaceLegacyBytes(
  sample: Awaited<ReturnType<typeof installLegacy>>,
  bytes: Buffer,
) {
  await writeFile(sample.objectPath, bytes);
  await writeFile(
    sample.headPath,
    JSON.stringify({
      ...JSON.parse(sample.head.toString()),
      sha256: digest(bytes),
      byteLength: bytes.length,
    }),
  );
}
export const cuts = [
  "before-validation",
  "before-admission",
  "sealed",
  "object-rename",
  "after-publish",
  "returned",
] as const;
export const modes = ["empty", "strict", "legacy", "removed"] as const;
export const recoveryId = historical("equal").row.id;
export async function cutWriter(root: string, cut: string, mode: string, kill: boolean) {
  let armed = false,
    hit = false;
  function interrupt(point: string) {
    if (armed && cut === point && !hit) {
      hit = true;
      if (kill) {
        writeSync(1, `parked ${point}\n`);
        // A private word with no notifier holds this exact stack until the parent kills us.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
      throw Error("cut at " + point);
    }
  }
  const { store, clock } = await openProfile(root, owner.hostEpoch, async (point, edge) => {
    if (point === "object-rename" && edge === "after") interrupt(point);
    if (point === "after-publish" && edge === "before") interrupt(point);
  });
  try {
    if (mode === "legacy") await installLegacy(store, "equal");
    const { row } = await retained(store, recoveryId);
    const prior = {
      ...row,
      ticket: null,
      sealedPin: null,
      expiresAt: null,
      report: { ...row.report, state: "saved" as const, blocker: false, records: [] },
    };
    if (mode === "strict" || mode === "removed") await store.saveRecovery(prior);
    if (mode === "removed") await store.removeRecovery(recoveryId);
    const ns = await Namespace.open(store.fs, owner.sourceKey);
    const loc = await ns.location({ kind: "recovery", key: row.id });
    const previous = await ns.head(loc);
    const candidate = storedRecoverySchema.parse({
      ...row,
      expiresAt: 129999,
      report: {
        ...row.report,
        records: row.report.records.map((record) => ({ ...record, expiresAt: 129999 })),
      },
    });
    const witness = {
      previous,
      expectedHash: digest(Buffer.from(JSON.stringify({ formatVersion: 1, value: candidate }))),
    };
    // Transfer the expectation before the cut, including on platforms with buffered stdout.
    if (kill) writeSync(1, JSON.stringify(witness) + "\n");
    const admit = store["admitted"].bind(store);
    store["admitted"] = (t) => {
      interrupt("before-admission");
      admit(t);
    };
    const publish = store.publish.bind(store);
    store.publish = (t) => {
      interrupt("sealed");
      return publish(t);
    };
    armed = true;
    const originalWall = Date.now;
    try {
      Date.now = () => 100000;
      clock.now = 0.5;
      interrupt("before-validation");
      await store.saveRecovery(row);
      interrupt("returned");
    } catch (error) {
      if (!hit) throw error;
    } finally {
      Date.now = originalWall;
    }
    if (!hit) throw Error("cut was never reached");
    return witness;
  } finally {
    await store.dispose();
  }
}
if (process.argv[2] === "--publication-cut-child") {
  const [root, cut, mode] = process.argv.slice(3);
  if (!root || !cut || !mode) throw Error("expected root cut mode");
  await cutWriter(root, cut, mode, true);
}
