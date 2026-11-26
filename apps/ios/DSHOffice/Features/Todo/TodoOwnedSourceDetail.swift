import Foundation

protocol TodoOwnedSourceServing: Sendable {
    func sourceDetail(task: TodoTask, index: Int) async throws -> TodoOwnedSourceDetail
}
enum TodoOwnedSourceDetail: Decodable {
    case work(TodoLinkedWorkRecord)

    private enum CodingKeys: String, CodingKey { case type, record }
    private enum Kind: String, Decodable { case work }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        switch try values.decode(Kind.self, forKey: .type) {
        case .work: self = try .work(values.decode(TodoLinkedWorkRecord.self, forKey: .record))
        }
    }

    func matches(_ source: TodoSource) -> Bool {
        switch self {
        case let .work(record):
            guard record.id == source.id, record.propertyId == source.parentId else { return false }
            return (source.type == "crm_task" && record.kind == "task")
                || (source.type == "enquiry" && record.kind == "enquiry")
        }
    }
}

struct TodoLinkedWorkRecord: Decodable {
    let id: String
    let kind: String
    let revision: Int
    let updatedAt: String
    let propertyId: String
    let data: [String: String]

    var title: String {
        [data["title"], data["subject"], data["name"]]
            .compactMap(\.self).first { !$0.isEmpty } ?? (kind == "enquiry" ? "Enquiry" : "CRM task")
    }
}
