#if DEBUG
    import Foundation

    @MainActor
    enum TwoPeople {
        static func start(_ model: AppModel) {
            guard var room = model.rooms.values.first else { return }
            let place = room.dmKey(with: "ana")
            let start = Date.now.timeIntervalSince1970 * 1000 - 10 * 60_000
            func line(_ seq: Int, _ from: String, _ body: String, choices: [String] = [], membersOnly: Bool = false) -> MessageView {
                MessageView(
                    seq: seq, from: from, at: start + Double(seq - 900) * 60_000, kind: "msg", body: body, event: false, mine: from == room.me, quote: nil,
                    choices: choices, chosen: nil, waiting: !choices.isEmpty, images: 0, task: nil, reactions: [], shown: body, plain: body,
                    membersOnly: membersOnly)
            }
            let question = line(902, "ana", "Which day do we ship?", choices: ["Tuesday", "Thursday"])
            let messages = [
                line(901, "ana", "The release notes are ready."), question,
                line(903, room.me, "I'll read the notes first.", membersOnly: true), line(904, "ana", "Take your time.", membersOnly: true),
            ]
            room.members.append(
                MemberView(
                    name: "ana", display: "Ana", kind: "human", role: nil, owner: false, lead: false, color: nil, here: true, activity: nil, sponsor: nil,
                    model: nil, harness: nil, mono: false, doing: []))
            room.places.append(
                PlaceView(
                    key: place, kind: "dm", title: "Ana", with: [room.me, "ana"], withMe: true, task: nil, lastSeq: 904, last: messages.last,
                    membersOnly: true))
            room.asks.append(
                AskView(
                    seq: question.seq, from: question.from, body: question.body, at: question.at, label: "Question for you", choices: question.choices, task: nil,
                    place: place, shown: question.shown, plain: question.plain, readByAll: true))
            model.rooms[room.code] = room
            model.feeds["\(room.code)|\(place)"] = Feed(messages: messages, whole: true)
        }
    }
#endif
