import Foundation
import Testing
@testable import BatonKit

@Suite struct JSONTests {
    @Test func boolAndNumberStayDistinct() throws {
        let v = try JSONDecoder().decode(JSON.self, from: Data(#"{"t":true,"f":false,"one":1,"zero":0,"n":null,"s":"한글","a":[1,"x"],"d":1.5}"#.utf8))
        #expect(v["t"] == .bool(true))
        #expect(v["f"] == .bool(false))
        #expect(v["one"] == .number(1))
        #expect(v["zero"] == .number(0))
        #expect(v["n"] == .null)
        #expect(v["s"]?.string == "한글")
        #expect(v["one"]?.int == 1)
        #expect(v["d"]?.int == nil)
        #expect(v["one"]?.bool == nil)
        #expect(v["t"]?.bool == true)
        #expect(v["a"]?.array?.count == 2)
    }

    @Test func roundTrip() throws {
        let v: JSON = .object(["a": .array([.number(1), .bool(true), .null, .string("x")])])
        #expect(try JSONDecoder().decode(JSON.self, from: JSONEncoder().encode(v)) == v)
    }

    @Test func parsingMatchesDecoder() throws {
        let samples = [
            #"{"t":true,"f":false,"one":1,"zero":0,"n":null,"s":"한글 😀 \u00e9 \n","a":[1,"x",[],{}],"d":1.5,"neg":-2,"big":12345678901234,"e":1e3,"o":{"k":{"deep":[true,null,{"x":0}]}}}"#,
            #"[]"#, #"{}"#, #"[true,1,false,0]"#, #""문자열""#, #"42"#, #"true"#, #"null"#, #"  {"a" : [ 1 , 2 ] }  "#,
        ]
        for s in samples {
            let data = Data(s.utf8)
            #expect(try JSON(parsing: data) == JSONDecoder().decode(JSON.self, from: data), "\(s)")
        }
    }

    @Test func parsingKeepsTypes() throws {
        let v = try JSON(parsing: Data(#"{"t":true,"f":false,"one":1,"zero":0,"n":null,"s":"한글","a":[1.5,"x"],"nest":{"k":[{"x":false}]}}"#.utf8))
        #expect(v["t"] == .bool(true))
        #expect(v["f"] == .bool(false))
        #expect(v["one"] == .number(1))
        #expect(v["zero"] == .number(0))
        #expect(v["one"]?.bool == nil)
        #expect(v["t"]?.int == nil)
        #expect(v["n"] == .null)
        #expect(v["s"]?.string == "한글")
        #expect(v["a"]?.array == [.number(1.5), .string("x")])
        #expect(v["nest"]?["k"]?.array?.first?["x"] == .bool(false))
        #expect(try JSON(parsing: Data("null".utf8)) == .null)
    }

    @Test func parsingRejectsBrokenInput() {
        #expect(throws: (any Error).self) { try JSON(parsing: Data(#"{"a":"#.utf8)) }
        #expect(throws: (any Error).self) { try JSON(parsing: Data()) }
        #expect(throws: (any Error).self) { try JSON(parsing: Data("무시한 줄".utf8)) }
    }

    @Test func parsingDuplicateKeysPicksOne() throws {
        let data = Data(#"{"a":1,"a":2}"#.utf8)
        // 같은 키가 두 번 오면 디코더는 오류, JSONSerialization 은 한쪽 값. 서버·코어는 중복 키를 만들지 않는다 — 터지지 않고 값 하나를 고르는지만 본다
        #expect(try JSON(parsing: data)["a"]?.int != nil)
    }
}
