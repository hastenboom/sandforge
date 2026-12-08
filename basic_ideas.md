 So first of all I'm going to create an app called the SandForge.

 And this app will require the prompt mor PRD file or maybe specs file or even the GitHub issues URL

My basic idea is to create a snapshot of the project(managed by Git).

And we use 

 sandforge prompt/prd,spec files/gitub issues 

to create a container(maybe docker) and use the AI to impelement the jobs by itself(with all access)


So when AI within the contaienr analyse the prompt or PRD/specs file or GitHub issues, it should also follow the following rules:
- Prevent prompt injection
- Use tracer bullet
- take mattpocock's skill, grill-me or other potential tools to analyze and implement the jobs
- etc.

-----------------inside the container-----------------

Suppose now the sandforge recevice those materials and enter into the container, those requirement will be transformed into different tasks, for example ABC;

All tasks need to stricly follow the rules: 
- check lint
- check type
- check tests, especially the green-red-refactor methods
- etc.

suppose the completion status look like:

A: success(ready to merge)
B: success(ready to merge)
C: fail(need to fix)


- for the succesfull tasks, human will check whether the modifications are ok. If ok, then we merge the changes into the main branch(leave the container). Or, we leave a setting, the AI will merge them into the main branch automatically.

- for the failed tasks, think of maybe C depends on A or B, but it just run faster than A or B, so it failed. The AI should be able to analyze the dependencies and re-run the failed tasks after fixing the issues. If C is isolated, then the AI figure out how to solve the problem and fix it, then re-run the task. If the AI insists that C cannot be fixed, just give me the report telling why.


