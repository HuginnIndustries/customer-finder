// MS18: T-KIT-05 (real TabularReader), T-DS-12 (encodings), T-DS-14 (fixture row × field counts).
import { FileTabularReader } from "../../src/adapters/tabular/index.js";
import { tabularReaderContract } from "../contract/tabular-reader.js";

tabularReaderContract("FileTabularReader (spec-M42)", () => new FileTabularReader());
