/** Fixture: one failing API call, after which the process must exit on its own. */
import { Evaluation } from "../api/evaluation";
import { Config } from "../config";

new Evaluation(new Config()).getDataset("d1").then((dataset) => console.log(JSON.stringify(dataset)));
